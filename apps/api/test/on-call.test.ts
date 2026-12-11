import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_KEYS } from "@irp/database/testing";
import { createTestContext, type TestContext } from "./helpers";

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const api = () => request(t.app);
const BASE = "/api/v1/on-call/schedules";
const DAY = 86_400_000;
const utcDate = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10);

// Daily UTC rotation Sam → Alex → Jordan that began 10 days ago at 00:00:
// today is shift 10, so Alex (10 % 3 = 1) is on call and Jordan is next.
const payments = (overrides: Record<string, unknown> = {}) => ({
  name: "Payments primary",
  description: "Business-hours and night pager for Payments",
  teamId: t.fx.teamId,
  timeZone: "UTC",
  rotations: [
    {
      name: "Daily",
      startDate: utcDate(-10),
      handoverTime: "00:00",
      lengthUnit: "day",
      participants: [t.fx.users.sam, t.fx.users.alex, t.fx.users.jordan],
    },
  ],
  ...overrides,
});

async function createSchedule(body = payments()) {
  const res = await api().post(BASE).set(await t.as("alex")).send(body);
  expect(res.status).toBe(201);
  return res.body.schedule as { id: number; [k: string]: unknown };
}

describe("on-call schedule API", () => {
  it("creates a schedule (admins only) and shows who is on call now and next", async () => {
    expect((await api().post(BASE).set(await t.as("sam")).send(payments())).status).toBe(403);
    const schedule = await createSchedule();
    expect(schedule).toMatchObject({
      name: "Payments primary",
      teamName: "Payments",
      timeZone: "UTC",
      rotations: [
        {
          position: 1,
          name: "Daily",
          handoverTime: "00:00",
          lengthUnit: "day",
          lengthCount: 1,
          endDate: null,
          participants: [{ name: "Sam" }, { name: "Alex" }, { name: "Jordan" }],
        },
      ],
      current: { user: { name: "Alex" }, source: "rotation" },
      policies: [],
    });
    const upcoming = schedule.upcoming as { user: { name: string }; start: string }[];
    expect(upcoming[0].user.name).toBe("Jordan");
    expect(upcoming[0].start).toBe(`${utcDate(1)}T00:00:00.000Z`);
    expect(upcoming[1].user.name).toBe("Sam");

    const list = await api().get(BASE).set(await t.as("sam"));
    expect(list.status).toBe(200);
    expect(list.body.schedules).toHaveLength(1);

    const { rows } = await t.deps.pool.query(`SELECT action FROM audit_log WHERE entity_type = 'on_call_schedule'`);
    expect(rows.map((r) => r.action)).toEqual(["on_call_schedule.create"]);
  });

  it("answers who is on call at any instant", async () => {
    const { id } = await createSchedule();
    const sam = await t.as("sam");
    const at = (iso: string) => api().get(`${BASE}/${id}/on-call`).query({ at: iso }).set(sam);
    expect((await at(`${utcDate(1)}T00:00:00Z`)).body).toMatchObject({ user: { name: "Jordan" }, source: "rotation" });
    expect((await at(`${utcDate(0)}T23:59:59Z`)).body.user.name).toBe("Alex");
    expect((await at(`${utcDate(-11)}T12:00:00Z`)).body).toMatchObject({ user: null, source: "gap" }); // before it started
    expect((await at("yesterday")).status).toBe(400);
    expect((await api().get(`${BASE}/${id}/on-call`).set(sam)).body.user.name).toBe("Alex"); // default: now
  });

  it("returns the calendar timeline with overrides applied", async () => {
    const { id } = await createSchedule();
    const alex = await t.as("alex");
    await api()
      .post(`${BASE}/${id}/overrides`)
      .set(alex)
      .send({ userId: t.fx.users.sam, startsAt: `${utcDate(2)}T12:00:00Z`, endsAt: `${utcDate(3)}T00:00:00Z`, reason: "vacation" })
      .expect(201);
    const res = await api()
      .get(`${BASE}/${id}/timeline`)
      .query({ from: `${utcDate(1)}T00:00:00Z`, to: `${utcDate(4)}T00:00:00Z` })
      .set(await t.as("jordan"));
    expect(res.status).toBe(200);
    expect(res.body.segments.map((s: { user: { name: string }; source: string }) => [s.user.name, s.source])).toEqual([
      ["Jordan", "rotation"],
      ["Sam", "rotation"],
      ["Sam", "override"],
      ["Alex", "rotation"],
    ]);
    const bad = (query: Record<string, string>) => api().get(`${BASE}/${id}/timeline`).query(query).set(alex);
    expect((await bad({ from: `${utcDate(4)}T00:00:00Z`, to: `${utcDate(1)}T00:00:00Z` })).status).toBe(400);
    expect((await bad({ from: `${utcDate(0)}T00:00:00Z`, to: `${utcDate(90)}T00:00:00Z` })).status).toBe(400);
  });

  it("validates schedules", async () => {
    const alex = await t.as("alex");
    const send = (body: object) => api().post(BASE).set(alex).send(body);
    expect((await send(payments({ timeZone: "Europe/Atlantis" }))).status).toBe(400);
    expect((await send(payments({ teamId: 999 }))).status).toBe(400);
    expect((await send(payments({ rotations: [{ startDate: utcDate(0), participants: [t.fx.users.eve] }] }))).body.error).toMatch(/Unknown user/);
    expect((await send(payments({ rotations: [{ startDate: utcDate(0), participants: [] }] }))).status).toBe(400);
    expect((await send(payments({ rotations: [{ startDate: utcDate(0), handoverTime: "9am", participants: [t.fx.users.sam] }] }))).status).toBe(400);
    await createSchedule();
    expect((await send(payments())).status).toBe(409);
  });

  it("replaces a schedule's settings and rotations", async () => {
    const { id } = await createSchedule();
    const res = await api()
      .put(`${BASE}/${id}`)
      .set(await t.as("alex"))
      .send(
        payments({
          name: "Payments (Athens)",
          timeZone: "Europe/Athens",
          rotations: [
            { name: "Weekly", startDate: utcDate(-7), lengthUnit: "week", participants: [t.fx.users.jordan, t.fx.users.sam] },
            { name: "Holiday cover", startDate: utcDate(30), endDate: utcDate(37), participants: [t.fx.users.alex] },
          ],
        })
      );
    expect(res.status).toBe(200);
    expect(res.body.schedule).toMatchObject({ name: "Payments (Athens)", timeZone: "Europe/Athens" });
    expect(res.body.schedule.rotations.map((r: { name: string; position: number }) => [r.position, r.name])).toEqual([
      [1, "Weekly"],
      [2, "Holiday cover"],
    ]);
    const { rows } = await t.deps.pool.query(`SELECT count(*)::int AS n FROM on_call_participants`);
    expect(rows[0].n).toBe(3);
  });

  it("keeps schedules inside their organization", async () => {
    const { id } = await createSchedule();
    const eve = await t.as("eve");
    expect((await api().get(`${BASE}/${id}`).set(eve)).status).toBe(404);
    expect((await api().get(`${BASE}/${id}/on-call`).set(eve)).status).toBe(404);
    expect((await api().get(`${BASE}/${id}/timeline`).set(eve)).status).toBe(404);
    expect((await api().put(`${BASE}/${id}`).set(eve).send(payments())).status).toBe(404);
    expect((await api().delete(`${BASE}/${id}`).set(eve)).status).toBe(404);
    expect((await api().get(BASE).set(eve)).body.schedules).toEqual([]);
  });
});

describe("overrides", () => {
  it("put someone else on call for a window, and can be removed", async () => {
    const { id } = await createSchedule();
    const alex = await t.as("alex");
    const now = Date.now();
    const body = { userId: t.fx.users.jordan, startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 3_600_000).toISOString(), reason: "sickness", note: "Alex is ill" };
    expect((await api().post(`${BASE}/${id}/overrides`).set(await t.as("sam")).send(body)).status).toBe(403);

    const created = await api().post(`${BASE}/${id}/overrides`).set(alex).send(body);
    expect(created.status).toBe(201);
    expect(created.body.override).toMatchObject({ userName: "Jordan", reason: "sickness", note: "Alex is ill" });

    let schedule = (await api().get(`${BASE}/${id}`).set(alex)).body.schedule;
    expect(schedule.current).toMatchObject({ user: { name: "Jordan" }, source: "override", overrideId: created.body.override.id });
    expect(schedule.overrides).toHaveLength(1);

    await api().delete(`${BASE}/${id}/overrides/${created.body.override.id}`).set(alex).expect(204);
    schedule = (await api().get(`${BASE}/${id}`).set(alex)).body.schedule;
    expect(schedule.current.user.name).toBe("Alex");
    expect((await api().delete(`${BASE}/${id}/overrides/${created.body.override.id}`).set(alex)).status).toBe(404);

    const { rows } = await t.deps.pool.query(`SELECT action FROM audit_log WHERE action LIKE 'on_call_override.%' ORDER BY id`);
    expect(rows.map((r) => r.action)).toEqual(["on_call_override.create", "on_call_override.delete"]);
  });

  it("overlapping overrides: the newest one is on call", async () => {
    const { id } = await createSchedule();
    const alex = await t.as("alex");
    const window = { startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() };
    await api().post(`${BASE}/${id}/overrides`).set(alex).send({ ...window, userId: t.fx.users.sam, reason: "vacation" }).expect(201);
    await api().post(`${BASE}/${id}/overrides`).set(alex).send({ ...window, userId: t.fx.users.jordan, reason: "holiday" }).expect(201);
    expect((await api().get(`${BASE}/${id}/on-call`).set(alex)).body.user.name).toBe("Jordan");
  });

  it("are validated", async () => {
    const { id } = await createSchedule();
    const alex = await t.as("alex");
    const send = (body: Record<string, unknown>) => api().post(`${BASE}/${id}/overrides`).set(alex).send(body);
    const window = { startsAt: "2026-12-24T00:00:00Z", endsAt: "2026-12-27T00:00:00Z" };
    expect((await send({ ...window, userId: t.fx.users.eve })).status).toBe(400); // another organization
    expect((await send({ userId: t.fx.users.sam, startsAt: window.endsAt, endsAt: window.startsAt })).status).toBe(400);
    expect((await send({ ...window, userId: t.fx.users.sam, reason: "bored" })).status).toBe(400);
    expect((await api().post(`${BASE}/999/overrides`).set(alex).send({ ...window, userId: t.fx.users.sam })).status).toBe(404);
  });
});

describe("escalation policies with an on-call schedule target", () => {
  const policyBody = (scheduleId: number) => ({
    name: "Payments on-call",
    steps: [
      { delayMinutes: 0, targets: [{ targetType: "on_call_schedule", targetId: scheduleId }] },
      { delayMinutes: 5, targets: [{ targetType: "team", targetId: t.fx.teamId }] },
    ],
  });

  it("accepts the target, names it, and lists the policy on the schedule", async () => {
    const { id } = await createSchedule();
    const alex = await t.as("alex");
    const res = await api().put(`/api/v1/escalation-policies/${t.fx.policyId}`).set(alex).send(policyBody(id));
    expect(res.status).toBe(200);
    expect(res.body.policy.steps[0].targets).toEqual([{ targetType: "on_call_schedule", targetId: id, name: "Payments primary" }]);
    const schedule = (await api().get(`${BASE}/${id}`).set(alex)).body.schedule;
    expect(schedule.policies).toEqual([{ id: t.fx.policyId, name: "Payments on-call" }]);
  });

  it("rejects unknown schedules and schedules of another organization", async () => {
    const alex = await t.as("alex");
    expect((await api().put(`/api/v1/escalation-policies/${t.fx.policyId}`).set(alex).send(policyBody(999))).body.error).toMatch(/Unknown on-call schedule/);
    const { rows } = await t.deps.pool.query(
      `INSERT INTO teams (organization_id, name) VALUES ($1, 'Other team') RETURNING id`,
      [t.fx.orgs.other]
    );
    const { rows: other } = await t.deps.pool.query(
      `INSERT INTO on_call_schedules (organization_id, team_id, name, time_zone) VALUES ($1, $2, 'Other', 'UTC') RETURNING id`,
      [t.fx.orgs.other, rows[0].id]
    );
    expect((await api().put(`/api/v1/escalation-policies/${t.fx.policyId}`).set(alex).send(policyBody(other[0].id))).status).toBe(400);
  });

  it("won't delete a schedule a policy still pages", async () => {
    const { id } = await createSchedule();
    const alex = await t.as("alex");
    await api().put(`/api/v1/escalation-policies/${t.fx.policyId}`).set(alex).send(policyBody(id)).expect(200);
    const blocked = await api().delete(`${BASE}/${id}`).set(alex);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/Payments on-call/);

    await api()
      .put(`/api/v1/escalation-policies/${t.fx.policyId}`)
      .set(alex)
      .send({ name: "Payments on-call", steps: [{ delayMinutes: 0, targets: [{ targetType: "user", targetId: t.fx.users.sam }] }] })
      .expect(200);
    await api().delete(`${BASE}/${id}`).set(alex).expect(204);
    const { rows } = await t.deps.pool.query(`SELECT count(*)::int AS n FROM on_call_rotations`);
    expect(rows[0].n).toBe(0);
  });

  it("an alert opens an incident and Escalate pages whoever is on call", async () => {
    const { id } = await createSchedule();
    const alex = await t.as("alex");
    await api()
      .put(`/api/v1/escalation-policies/${t.fx.policyId}`)
      .set(alex)
      .send({
        name: "Payments on-call",
        steps: [
          { delayMinutes: 0, targets: [{ targetType: "user", targetId: t.fx.users.sam }] },
          { delayMinutes: 5, targets: [{ targetType: "on_call_schedule", targetId: id }] },
        ],
      })
      .expect(200);
    // Jordan covers for Alex today.
    await api()
      .post(`${BASE}/${id}/overrides`)
      .set(alex)
      .send({ userId: t.fx.users.jordan, startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(), reason: "sickness" })
      .expect(201);

    const alert = await t.alert(TEST_KEYS.checkout, { title: "Checkout 5xx above 5%", severity: "critical", source: "prometheus" });
    expect(alert.status).toBe(202);
    const sam = await t.as("sam");
    await api().post("/api/v1/incidents/1/escalate").set(sam).expect(200); // step 1: Sam
    await api().post("/api/v1/incidents/1/escalate").set(sam).expect(200); // step 2: the schedule

    const { rows } = await t.deps.pool.query(
      `SELECT u.name, n.escalation_level AS level FROM notifications n JOIN users u ON u.id = n.user_id ORDER BY n.escalation_level, u.name`
    );
    expect(rows).toEqual([
      { name: "Sam", level: 1 },
      { name: "Jordan", level: 2 },
    ]);
    const { rows: events } = await t.deps.pool.query(`SELECT message FROM timeline_events WHERE event_type = 'INCIDENT_ESCALATED' ORDER BY id`);
    expect(events.at(-1)!.message).toBe("Escalated to level 2: paged Jordan (on call for Payments primary)");
  });
});
