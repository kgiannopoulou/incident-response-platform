import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFixtures, setupTestDatabase, type Fixtures } from "@irp/database/testing";
import { QUEUES } from "@irp/shared";
import type { Pool } from "pg";
import type { WorkerContext } from "../src/context";
import { escalateIncident } from "../src/escalation";
import { handleAckTimeout } from "../src/ack-timeout";
import { rulesDrafter } from "../src/ai-drafter";
import { rulesInvestigator } from "../src/investigator/investigators";

// Escalation steps that target an on-call schedule are resolved to a person
// when the step is paged — by the worker, possibly long after the incident
// opened — never when the incident was created.

let pool: Pool;
let ctx: WorkerContext;
let fx: Fixtures;

beforeAll(async () => {
  pool = await setupTestDatabase();
  const url = new URL(process.env.REDIS_URL ?? "redis://localhost:6380");
  url.pathname = "/2";
  const connection = { url: url.toString() };
  ctx = {
    pool,
    redis: new Redis(url.toString(), { maxRetriesPerRequest: null }),
    notificationsQueue: new Queue(QUEUES.notifications, { connection }),
    escalationsQueue: new Queue(QUEUES.escalations, { connection }),
    webhooksQueue: new Queue(QUEUES.webhooks, { connection }),
    deadLetterQueue: new Queue(QUEUES.deadLetter, { connection }),
    aiDraftsQueue: new Queue(QUEUES.aiDrafts, { connection }),
    investigationsQueue: new Queue(QUEUES.investigations, { connection }),
    chatQueue: new Queue(QUEUES.chat, { connection }),
    drafter: rulesDrafter,
    investigator: rulesInvestigator,
    email: async () => ({ messageId: "<test>" }),
    webOrigin: "http://fireline.test",
    blockPrivateWebhookTargets: false,
  };
});
afterAll(async () => {
  await Promise.all([ctx.notificationsQueue, ctx.escalationsQueue, ctx.webhooksQueue, ctx.deadLetterQueue, ctx.aiDraftsQueue, ctx.investigationsQueue].map((q) => q.close()));
  await ctx.redis.quit();
  await pool.end();
});
beforeEach(async () => {
  fx = await resetFixtures(pool);
  await ctx.redis.flushdb();
});
afterEach(() => {
  vi.useRealTimers();
});

const DAY = 86_400_000;
const utcDate = (d: Date) => d.toISOString().slice(0, 10);

// A daily UTC rotation that started `daysAgo` days ago at 00:00, so who is
// on call today is participants[daysAgo % n].
async function createSchedule(participants: number[], { daysAgo = 0, name = "Payments primary" } = {}) {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO on_call_schedules (organization_id, team_id, name, time_zone) VALUES ($1, $2, $3, 'UTC') RETURNING id`,
    [fx.orgs.acme, fx.teamId, name]
  );
  const scheduleId = rows[0].id;
  const { rows: rot } = await pool.query<{ id: number }>(
    `INSERT INTO on_call_rotations (schedule_id, position, start_date, handover_time, length_unit, length_count)
     VALUES ($1, 1, $2, '00:00', 'day', 1) RETURNING id`,
    [scheduleId, utcDate(new Date(Date.now() - daysAgo * DAY))]
  );
  for (const [i, userId] of participants.entries()) {
    await pool.query(`INSERT INTO on_call_participants (rotation_id, user_id, position) VALUES ($1, $2, $3)`, [rot[0].id, userId, i + 1]);
  }
  return scheduleId;
}

// Make step `position` of the fixture policy page the schedule instead of its user/team.
async function targetSchedule(position: number, scheduleId: number) {
  await pool.query(
    `UPDATE escalation_step_targets SET target_type = 'on_call_schedule', user_id = NULL, team_id = NULL, schedule_id = $2
     WHERE step_id = (SELECT id FROM escalation_steps WHERE policy_id = $1 AND position = $3)`,
    [fx.policyId, scheduleId, position]
  );
}

async function openIncident() {
  const { rows } = await pool.query<{ id: number }>(
    `INSERT INTO incidents (organization_id, number, service_id, title, severity, next_escalation_at)
     VALUES ($1, 1, $2, 'Checkout down', 'sev1', now() - interval '1 second') RETURNING id`,
    [fx.orgs.acme, fx.services.checkout]
  );
  return rows[0].id;
}
const makeDue = (id: number) => pool.query(`UPDATE incidents SET next_escalation_at = now() - interval '1 second' WHERE id = $1`, [id]);
const paged = async (id: number) =>
  (
    await pool.query<{ name: string; level: number }>(
      `SELECT u.name, n.escalation_level AS level FROM notifications n JOIN users u ON u.id = n.user_id
       WHERE n.incident_id = $1 ORDER BY n.escalation_level, u.name`,
      [id]
    )
  ).rows;
const timeline = async (id: number) =>
  (await pool.query<{ message: string; metadata: Record<string, unknown> }>(`SELECT message, metadata FROM timeline_events WHERE incident_id = $1 ORDER BY id`, [id])).rows;

describe("paging an on-call schedule", () => {
  it("pages the person currently on call, and says so on the timeline", async () => {
    const scheduleId = await createSchedule([fx.users.sam, fx.users.jordan], { daysAgo: 1 }); // today: Jordan
    await targetSchedule(1, scheduleId);
    const id = await openIncident();

    await escalateIncident(ctx, id);
    expect(await paged(id)).toEqual([{ name: "Jordan", level: 1 }]);
    const [event] = await timeline(id);
    expect(event.message).toBe("Paged Jordan (on call for Payments primary) (escalation level 1)");
    expect(event.metadata).toMatchObject({
      level: 1,
      userIds: [fx.users.jordan],
      onCall: [{ scheduleId, scheduleName: "Payments primary", userId: fx.users.jordan, userName: "Jordan" }],
    });
  });

  it("resolves the responder when the step runs, not when the incident opened", async () => {
    const scheduleId = await createSchedule([fx.users.sam, fx.users.jordan]); // today: Sam, tomorrow: Jordan
    await targetSchedule(2, scheduleId); // step 2 is due 1 min after trigger
    const id = await openIncident();
    await escalateIncident(ctx, id); // step 1: Sam (user target)
    expect(await paged(id)).toEqual([{ name: "Sam", level: 1 }]);

    // The step-2 job is delayed past the handover (worker backlog, outage):
    // it runs tomorrow, when Jordan is on call.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + DAY));
    await makeDue(id);
    await escalateIncident(ctx, id);
    expect(await paged(id)).toEqual([
      { name: "Sam", level: 1 },
      { name: "Jordan", level: 2 },
    ]);
  });

  it("picks up an override added after the incident opened", async () => {
    const scheduleId = await createSchedule([fx.users.sam]);
    await targetSchedule(1, scheduleId);
    const id = await openIncident();
    // Sam calls in sick before the page goes out; Jordan covers.
    await pool.query(
      `INSERT INTO on_call_overrides (schedule_id, user_id, starts_at, ends_at, reason) VALUES ($1, $2, now() - interval '1 hour', now() + interval '8 hours', 'sickness')`,
      [scheduleId, fx.users.jordan]
    );
    await escalateIncident(ctx, id);
    expect(await paged(id)).toEqual([{ name: "Jordan", level: 1 }]);
  });

  it("the newest of two overlapping overrides wins", async () => {
    const scheduleId = await createSchedule([fx.users.sam]);
    await targetSchedule(1, scheduleId);
    for (const userId of [fx.users.alex, fx.users.jordan]) {
      await pool.query(
        `INSERT INTO on_call_overrides (schedule_id, user_id, starts_at, ends_at) VALUES ($1, $2, now() - interval '1 hour', now() + interval '1 hour')`,
        [scheduleId, userId]
      );
    }
    const id = await openIncident();
    await escalateIncident(ctx, id);
    expect(await paged(id)).toEqual([{ name: "Jordan", level: 1 }]);
  });

  it("a schedule with nobody on call pages no one, records the gap, and escalation moves on", async () => {
    const scheduleId = await createSchedule([fx.users.sam], { daysAgo: -3 }); // starts in 3 days
    await targetSchedule(1, scheduleId);
    const id = await openIncident();

    expect(await escalateIncident(ctx, id)).toEqual({ paged: true, notifications: 0 });
    const [event] = await timeline(id);
    expect(event.message).toBe("Paged nobody on call for Payments primary (escalation level 1)");
    expect(event.metadata).toMatchObject({ onCall: [{ scheduleId, userId: null }] });
    const { rows } = await pool.query(`SELECT escalation_level, next_escalation_at IS NOT NULL AS scheduled FROM incidents WHERE id = $1`, [id]);
    expect(rows[0]).toEqual({ escalation_level: 1, scheduled: true });

    await makeDue(id);
    await escalateIncident(ctx, id); // step 2: Alex
    expect(await paged(id)).toEqual([{ name: "Alex", level: 2 }]);
  });

  it("an empty rotation is a gap too", async () => {
    const scheduleId = await createSchedule([]);
    await targetSchedule(1, scheduleId);
    const id = await openIncident();
    await escalateIncident(ctx, id);
    expect(await paged(id)).toEqual([]);
    expect((await timeline(id))[0].message).toContain("nobody on call for Payments primary");
  });

  it("pages the on-call person once when they're also targeted directly", async () => {
    const scheduleId = await createSchedule([fx.users.sam]);
    const { rows } = await pool.query(`SELECT id FROM escalation_steps WHERE policy_id = $1 AND position = 1`, [fx.policyId]);
    await pool.query(`INSERT INTO escalation_step_targets (step_id, target_type, schedule_id) VALUES ($1, 'on_call_schedule', $2)`, [rows[0].id, scheduleId]);
    const id = await openIncident();
    await escalateIncident(ctx, id);
    expect(await paged(id)).toEqual([{ name: "Sam", level: 1 }]);
  });

  it("the acknowledgement timeout resolves the schedule at the moment it fires", async () => {
    const scheduleId = await createSchedule([fx.users.sam, fx.users.jordan]);
    await targetSchedule(2, scheduleId);
    await pool.query(`UPDATE escalation_policies SET ack_timeout_minutes = 5 WHERE id = $1`, [fx.policyId]);
    const id = await openIncident();
    await escalateIncident(ctx, id); // step 1: Sam

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + DAY)); // Jordan's day
    await pool.query(`UPDATE incidents SET ack_deadline_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await handleAckTimeout(ctx, id);
    expect(await paged(id)).toEqual([
      { name: "Sam", level: 1 },
      { name: "Jordan", level: 2 },
    ]);
  });
});
