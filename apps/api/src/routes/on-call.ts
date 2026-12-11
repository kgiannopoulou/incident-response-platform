import { Router } from "express";
import { z } from "zod";
import { loadScheduleSpecs, type LoadedSchedule, type PoolClient } from "@irp/database";
import {
  MAX_TIMELINE_DAYS,
  onCallAt,
  onCallOverrideSchema,
  onCallScheduleSchema,
  onCallTimeline,
  type OnCallScheduleInput,
} from "@irp/shared";
import type { Deps } from "../deps";
import { audit } from "../lib/audit";
import { requireAdmin } from "../lib/auth";
import { runTx } from "../lib/effects";
import { HttpError, notFound, parseId } from "../lib/http";

// On-call schedules: which person on a team is on call, and when.
//
//   GET    /on-call/schedules                          every schedule, with who is on call now and next
//   GET    /on-call/schedules/:id
//   GET    /on-call/schedules/:id/on-call?at=ISO       who is on call at an instant (default: now)
//   GET    /on-call/schedules/:id/timeline?from&to     final shifts, overrides applied (calendar)
//   POST   /on-call/schedules                          (admin) create
//   PUT    /on-call/schedules/:id                      (admin) replace settings and all rotations
//   DELETE /on-call/schedules/:id                      (admin) only when no escalation policy uses it
//   POST   /on-call/schedules/:id/overrides            (admin) put someone else on call for a window
//   DELETE /on-call/schedules/:id/overrides/:oid       (admin)
//
// Nothing here stores "who is on call": it's calculated from the rotations
// and overrides every time (packages/shared/src/oncall.ts), the same way the
// worker calculates it when it pages an escalation step.

type Db = Pick<PoolClient, "query">;
const DAY_MS = 86_400_000;

async function scheduleRows(db: Db, organizationId: number, scheduleId: number | null = null) {
  const { rows } = await db.query<{
    id: number;
    name: string;
    description: string;
    team_id: number;
    team_name: string;
    time_zone: string;
    created_at: Date;
    updated_at: Date;
    rotations: {
      id: number;
      position: number;
      name: string;
      startDate: string;
      endDate: string | null;
      handoverTime: string;
      lengthUnit: "day" | "week";
      lengthCount: number;
      participants: { id: number; name: string }[];
    }[];
    overrides: {
      id: number;
      userId: number;
      userName: string;
      startsAt: string;
      endsAt: string;
      reason: string;
      note: string;
      createdBy: string | null;
      createdAt: string;
    }[];
    policies: { id: number; name: string }[];
  }>(
    `SELECT s.id, s.name, s.description, s.team_id, t.name AS team_name, s.time_zone, s.created_at, s.updated_at,
       COALESCE((
         SELECT json_agg(json_build_object(
           'id', r.id, 'position', r.position, 'name', r.name,
           'startDate', to_char(r.start_date, 'YYYY-MM-DD'), 'endDate', to_char(r.end_date, 'YYYY-MM-DD'),
           'handoverTime', to_char(r.handover_time, 'HH24:MI'), 'lengthUnit', r.length_unit, 'lengthCount', r.length_count,
           'participants', COALESCE((
             SELECT json_agg(json_build_object('id', u.id, 'name', u.name) ORDER BY p.position)
             FROM on_call_participants p JOIN users u ON u.id = p.user_id WHERE p.rotation_id = r.id), '[]')
         ) ORDER BY r.position)
         FROM on_call_rotations r WHERE r.schedule_id = s.id), '[]') AS rotations,
       COALESCE((
         SELECT json_agg(json_build_object(
           'id', o.id, 'userId', o.user_id, 'userName', u.name, 'startsAt', o.starts_at, 'endsAt', o.ends_at,
           'reason', o.reason, 'note', o.note, 'createdBy', cb.name, 'createdAt', o.created_at) ORDER BY o.starts_at, o.id)
         FROM on_call_overrides o JOIN users u ON u.id = o.user_id LEFT JOIN users cb ON cb.id = o.created_by
         WHERE o.schedule_id = s.id AND o.ends_at > now()), '[]') AS overrides,
       COALESCE((
         SELECT json_agg(DISTINCT jsonb_build_object('id', p.id, 'name', p.name))
         FROM escalation_step_targets et
         JOIN escalation_steps st ON st.id = et.step_id
         JOIN escalation_policies p ON p.id = st.policy_id
         WHERE et.schedule_id = s.id), '[]') AS policies
     FROM on_call_schedules s JOIN teams t ON t.id = s.team_id
     WHERE s.organization_id = $1 AND ($2::int IS NULL OR s.id = $2)
     ORDER BY s.name`,
    [organizationId, scheduleId]
  );
  return rows;
}

async function userNames(db: Db, ids: number[]) {
  if (!ids.length) return new Map<number, string>();
  const { rows } = await db.query<{ id: number; name: string }>(`SELECT id, name FROM users WHERE id = ANY($1::int[])`, [ids]);
  return new Map(rows.map((u) => [u.id, u.name]));
}

// Final shifts with names: what the calendar and "upcoming" lists show.
async function namedTimeline(db: Db, spec: LoadedSchedule, from: Date, to: Date) {
  const segments = onCallTimeline(spec, from, to);
  const names = await userNames(db, [...new Set(segments.flatMap((s) => (s.userId ? [s.userId] : [])))]);
  return segments.map((s) => ({
    start: s.start,
    end: s.end,
    user: s.userId ? { id: s.userId, name: names.get(s.userId) ?? "Unknown" } : null,
    source: s.source,
    rotationId: s.rotationIndex === null ? null : (spec.rotations[s.rotationIndex]?.id ?? null),
    overrideId: s.overrideId,
  }));
}

// Schedules as the API returns them: settings, rotations, upcoming
// overrides, the policies paging it, and who is on call now and next.
async function loadSchedules(db: Db, organizationId: number, scheduleId: number | null = null) {
  const rows = await scheduleRows(db, organizationId, scheduleId);
  const now = new Date();
  const specs = await loadScheduleSpecs(db, rows.map((r) => r.id), now);
  return Promise.all(
    rows.map(async (row) => {
      const spec = specs.get(row.id)!;
      const horizon = new Date(now.getTime() + 28 * DAY_MS);
      const [first, ...upcoming] = await namedTimeline(db, spec, now, horizon);
      // The timeline starts at `now`; report when the current shift or override actually began.
      const started = onCallAt(spec, now)?.start;
      const current = first && first.user && started ? { ...first, start: started } : first;
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        teamId: row.team_id,
        teamName: row.team_name,
        timeZone: row.time_zone,
        rotations: row.rotations,
        overrides: row.overrides,
        policies: row.policies,
        current: current ?? null,
        // Whole shifts only: the last segment is cut off by the horizon.
        upcoming: upcoming.filter((s) => s.end < horizon).slice(0, 8),
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
    })
  );
}

// Rotation members and the team must belong to the caller's organization.
async function assertScheduleRefs(db: Db, organizationId: number, data: OnCallScheduleInput) {
  const userIds = [...new Set(data.rotations.flatMap((r) => r.participants))];
  const { rows } = await db.query<{ team: boolean; users: number }>(
    `SELECT EXISTS (SELECT 1 FROM teams WHERE id = $2 AND organization_id = $1) AS team,
            (SELECT count(*)::int FROM organization_members WHERE organization_id = $1 AND user_id = ANY($3::int[])) AS users`,
    [organizationId, data.teamId, userIds]
  );
  if (!rows[0].team) throw new HttpError(400, "Unknown team");
  if (rows[0].users !== userIds.length) throw new HttpError(400, "Unknown user in rotation members");
}

async function writeRotations(db: Db, scheduleId: number, data: OnCallScheduleInput) {
  await db.query(`DELETE FROM on_call_rotations WHERE schedule_id = $1`, [scheduleId]);
  for (const [i, r] of data.rotations.entries()) {
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO on_call_rotations (schedule_id, position, name, start_date, end_date, handover_time, length_unit, length_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [scheduleId, i + 1, r.name, r.startDate, r.endDate, r.handoverTime, r.lengthUnit, r.lengthCount]
    );
    for (const [j, userId] of r.participants.entries()) {
      await db.query(`INSERT INTO on_call_participants (rotation_id, user_id, position) VALUES ($1, $2, $3)`, [rows[0].id, userId, j + 1]);
    }
  }
}

const summary = (data: OnCallScheduleInput) => ({
  name: data.name,
  teamId: data.teamId,
  timeZone: data.timeZone,
  rotations: data.rotations.map((r) => ({
    startDate: r.startDate,
    handoverTime: r.handoverTime,
    length: `${r.lengthCount} ${r.lengthUnit}`,
    participants: r.participants,
  })),
});

const isoQuery = (value: unknown, name: string) => {
  if (value === undefined) return null;
  const parsed = z.iso.datetime({ offset: true }).safeParse(value);
  if (!parsed.success) throw new HttpError(400, `${name} must be an ISO 8601 timestamp with a time zone, e.g. 2026-12-24T09:00:00Z`);
  return new Date(parsed.data);
};

export function onCallRouter(deps: Deps) {
  const router = Router();

  router.get("/schedules", async (req, res) => {
    res.json({ schedules: await loadSchedules(deps.pool, req.user!.organizationId) });
  });

  router.get("/schedules/:id", async (req, res) => {
    const [schedule] = await loadSchedules(deps.pool, req.user!.organizationId, parseId(req.params.id, "On-call schedule"));
    if (!schedule) throw notFound("On-call schedule");
    res.json({ schedule });
  });

  // "Given a schedule and a timestamp, who is on call?"
  router.get("/schedules/:id/on-call", async (req, res) => {
    const id = parseId(req.params.id, "On-call schedule");
    const at = isoQuery(req.query.at, "at") ?? new Date();
    const { rows } = await deps.pool.query(`SELECT 1 FROM on_call_schedules WHERE id = $1 AND organization_id = $2`, [id, req.user!.organizationId]);
    if (!rows[0]) throw notFound("On-call schedule");
    const spec = (await loadScheduleSpecs(deps.pool, [id], at)).get(id)!;
    const onCall = onCallAt(spec, at);
    const names = await userNames(deps.pool, onCall ? [onCall.userId] : []);
    res.json({
      at,
      timeZone: spec.timeZone,
      user: onCall ? { id: onCall.userId, name: names.get(onCall.userId) ?? "Unknown" } : null,
      source: onCall?.source ?? "gap",
      start: onCall?.start ?? null,
      end: onCall?.end ?? null,
      overrideId: onCall?.overrideId ?? null,
      rotationId: onCall?.rotationIndex == null ? null : (spec.rotations[onCall.rotationIndex]?.id ?? null),
    });
  });

  router.get("/schedules/:id/timeline", async (req, res) => {
    const id = parseId(req.params.id, "On-call schedule");
    const from = isoQuery(req.query.from, "from") ?? new Date();
    const to = isoQuery(req.query.to, "to") ?? new Date(from.getTime() + 14 * DAY_MS);
    if (to <= from) throw new HttpError(400, "to must be after from");
    if (to.getTime() - from.getTime() > MAX_TIMELINE_DAYS * DAY_MS) throw new HttpError(400, `The window can span at most ${MAX_TIMELINE_DAYS} days`);
    const { rows } = await deps.pool.query(`SELECT 1 FROM on_call_schedules WHERE id = $1 AND organization_id = $2`, [id, req.user!.organizationId]);
    if (!rows[0]) throw notFound("On-call schedule");
    const spec = (await loadScheduleSpecs(deps.pool, [id], from)).get(id)!;
    res.json({ from, to, timeZone: spec.timeZone, segments: await namedTimeline(deps.pool, spec, from, to) });
  });

  router.post("/schedules", requireAdmin, async (req, res) => {
    const data = onCallScheduleSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const schedule = await runTx(deps, async (db) => {
      await assertScheduleRefs(db, orgId, data);
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO on_call_schedules (organization_id, team_id, name, description, time_zone, created_by)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (organization_id, name) DO NOTHING RETURNING id`,
        [orgId, data.teamId, data.name, data.description, data.timeZone, req.user!.id]
      );
      if (!rows[0]) throw new HttpError(409, `An on-call schedule named "${data.name}" already exists`);
      await writeRotations(db, rows[0].id, data);
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "on_call_schedule.create",
        entityType: "on_call_schedule",
        entityId: rows[0].id,
        details: summary(data),
      });
      return (await loadSchedules(db, orgId, rows[0].id))[0];
    });
    res.status(201).json({ schedule });
  });

  router.put("/schedules/:id", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "On-call schedule");
    const data = onCallScheduleSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const schedule = await runTx(deps, async (db) => {
      const { rows } = await db.query(`SELECT id FROM on_call_schedules WHERE id = $1 AND organization_id = $2 FOR NO KEY UPDATE`, [id, orgId]);
      if (!rows[0]) throw notFound("On-call schedule");
      await assertScheduleRefs(db, orgId, data);
      const { rows: clash } = await db.query(`SELECT 1 FROM on_call_schedules WHERE organization_id = $1 AND name = $2 AND id <> $3`, [
        orgId,
        data.name,
        id,
      ]);
      if (clash[0]) throw new HttpError(409, `An on-call schedule named "${data.name}" already exists`);
      await db.query(
        `UPDATE on_call_schedules SET name = $2, description = $3, team_id = $4, time_zone = $5, updated_at = now() WHERE id = $1`,
        [id, data.name, data.description, data.teamId, data.timeZone]
      );
      await writeRotations(db, id, data);
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "on_call_schedule.update",
        entityType: "on_call_schedule",
        entityId: id,
        details: summary(data),
      });
      return (await loadSchedules(db, orgId, id))[0];
    });
    res.json({ schedule });
  });

  router.delete("/schedules/:id", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "On-call schedule");
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db) => {
      const { rows } = await db.query<{ name: string }>(`SELECT name FROM on_call_schedules WHERE id = $1 AND organization_id = $2 FOR UPDATE`, [id, orgId]);
      if (!rows[0]) throw notFound("On-call schedule");
      const { rows: policies } = await db.query<{ name: string }>(
        `SELECT DISTINCT p.name FROM escalation_step_targets et
         JOIN escalation_steps st ON st.id = et.step_id JOIN escalation_policies p ON p.id = st.policy_id
         WHERE et.schedule_id = $1 ORDER BY p.name`,
        [id]
      );
      if (policies.length) {
        throw new HttpError(409, `Still paged by ${policies.map((p) => p.name).join(", ")} — remove it from those escalation policies first`);
      }
      await db.query(`DELETE FROM on_call_schedules WHERE id = $1`, [id]);
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "on_call_schedule.delete",
        entityType: "on_call_schedule",
        entityId: id,
        details: { name: rows[0].name },
      });
    });
    res.status(204).end();
  });

  router.post("/schedules/:id/overrides", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "On-call schedule");
    const data = onCallOverrideSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const override = await runTx(deps, async (db) => {
      const { rows } = await db.query(`SELECT id FROM on_call_schedules WHERE id = $1 AND organization_id = $2`, [id, orgId]);
      if (!rows[0]) throw notFound("On-call schedule");
      const { rows: member } = await db.query(`SELECT 1 FROM organization_members WHERE organization_id = $1 AND user_id = $2`, [orgId, data.userId]);
      if (!member[0]) throw new HttpError(400, "Unknown user");
      const { rows: created } = await db.query<{ id: number }>(
        `INSERT INTO on_call_overrides (schedule_id, user_id, starts_at, ends_at, reason, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [id, data.userId, data.startsAt, data.endsAt, data.reason, data.note, req.user!.id]
      );
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "on_call_override.create",
        entityType: "on_call_schedule",
        entityId: id,
        details: { overrideId: created[0].id, userId: data.userId, startsAt: data.startsAt, endsAt: data.endsAt, reason: data.reason },
      });
      const { rows: out } = await db.query(
        `SELECT o.id, o.user_id AS "userId", u.name AS "userName", o.starts_at AS "startsAt", o.ends_at AS "endsAt", o.reason, o.note
         FROM on_call_overrides o JOIN users u ON u.id = o.user_id WHERE o.id = $1`,
        [created[0].id]
      );
      return out[0];
    });
    res.status(201).json({ override });
  });

  router.delete("/schedules/:id/overrides/:overrideId", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "On-call schedule");
    const overrideId = parseId(req.params.overrideId, "Override");
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db) => {
      const { rows } = await db.query<{ user_id: number }>(
        `DELETE FROM on_call_overrides o USING on_call_schedules s
         WHERE o.id = $1 AND o.schedule_id = $2 AND s.id = o.schedule_id AND s.organization_id = $3 RETURNING o.user_id`,
        [overrideId, id, orgId]
      );
      if (!rows[0]) throw notFound("Override");
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "on_call_override.delete",
        entityType: "on_call_schedule",
        entityId: id,
        details: { overrideId, userId: rows[0].user_id },
      });
    });
    res.status(204).end();
  });

  return router;
}
