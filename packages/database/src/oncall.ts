import type pg from "pg";
import { onCallAt, type OnCallNow, type OverrideSpec, type RotationSpec } from "@irp/shared";

// Loads on-call schedules in the shape the pure calculation
// (packages/shared/src/oncall.ts) works on, and answers "who is on call".
// Shared by the API (dashboard, calendar) and by escalation paging.

type Db = Pick<pg.PoolClient, "query">;

export type LoadedSchedule = {
  id: number;
  name: string;
  teamId: number;
  timeZone: string;
  rotations: RotationSpec[];
  overrides: OverrideSpec[];
};

// Overrides that ended before `from` are not loaded: they can no longer
// affect anything calculated from `from` onwards.
export async function loadScheduleSpecs(db: Db, scheduleIds: readonly number[], from: Date = new Date()): Promise<Map<number, LoadedSchedule>> {
  const result = new Map<number, LoadedSchedule>();
  if (scheduleIds.length === 0) return result;
  const { rows: schedules } = await db.query<{ id: number; name: string; team_id: number; time_zone: string }>(
    `SELECT id, name, team_id, time_zone FROM on_call_schedules WHERE id = ANY($1::int[])`,
    [scheduleIds]
  );
  for (const s of schedules) result.set(s.id, { id: s.id, name: s.name, teamId: s.team_id, timeZone: s.time_zone, rotations: [], overrides: [] });

  const { rows: rotations } = await db.query<{
    id: number;
    schedule_id: number;
    start_date: string;
    end_date: string | null;
    handover_time: string;
    length_unit: "day" | "week";
    length_count: number;
    participants: number[];
  }>(
    `SELECT r.id, r.schedule_id, to_char(r.start_date, 'YYYY-MM-DD') AS start_date, to_char(r.end_date, 'YYYY-MM-DD') AS end_date,
            to_char(r.handover_time, 'HH24:MI') AS handover_time, r.length_unit, r.length_count,
            COALESCE((SELECT array_agg(p.user_id ORDER BY p.position) FROM on_call_participants p WHERE p.rotation_id = r.id), '{}') AS participants
     FROM on_call_rotations r WHERE r.schedule_id = ANY($1::int[]) ORDER BY r.schedule_id, r.position`,
    [scheduleIds]
  );
  for (const r of rotations) {
    result.get(r.schedule_id)!.rotations.push({
      id: r.id,
      startDate: r.start_date,
      endDate: r.end_date,
      handoverTime: r.handover_time,
      lengthUnit: r.length_unit,
      lengthCount: r.length_count,
      participants: r.participants,
    });
  }

  const { rows: overrides } = await db.query<{ id: number; schedule_id: number; user_id: number; starts_at: Date; ends_at: Date }>(
    `SELECT id, schedule_id, user_id, starts_at, ends_at FROM on_call_overrides
     WHERE schedule_id = ANY($1::int[]) AND ends_at > $2 ORDER BY id`,
    [scheduleIds, from]
  );
  for (const o of overrides) {
    result.get(o.schedule_id)!.overrides.push({
      id: o.id,
      userId: o.user_id,
      startsAt: o.starts_at,
      endsAt: o.ends_at,
    });
  }
  return result;
}

export type ScheduleResponder = {
  scheduleId: number;
  scheduleName: string;
  responder: { id: number; name: string } | null; // null = nobody on call
  onCall: OnCallNow | null;
};

// Who is on call for each schedule at `at`. Evaluated when it is asked —
// for paging, that is the moment the escalation step runs.
export async function resolveOnCall(db: Db, scheduleIds: readonly number[], at: Date = new Date()): Promise<ScheduleResponder[]> {
  const specs = await loadScheduleSpecs(db, scheduleIds, at);
  const answers = [...specs.values()].map((spec) => ({ spec, onCall: onCallAt(spec, at) }));
  const userIds = [...new Set(answers.flatMap((a) => (a.onCall ? [a.onCall.userId] : [])))];
  const { rows: users } = userIds.length
    ? await db.query<{ id: number; name: string }>(`SELECT id, name FROM users WHERE id = ANY($1::int[])`, [userIds])
    : { rows: [] as { id: number; name: string }[] };
  const names = new Map(users.map((u) => [u.id, u.name]));
  return answers.map(({ spec, onCall }) => ({
    scheduleId: spec.id,
    scheduleName: spec.name,
    responder: onCall && names.has(onCall.userId) ? { id: onCall.userId, name: names.get(onCall.userId)! } : null,
    onCall,
  }));
}
