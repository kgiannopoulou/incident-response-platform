import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntegrationProvider } from "@irp/shared";
import { ADAPTERS } from "../src/integrations";
import { createTestContext, type TestContext } from "./helpers";

// Monitoring integrations end to end: admin API → provider webhook →
// verification → normalization → the existing ingestion pipeline.
// Payloads are the samples in scripts/integration-samples/.

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const api = () => request(t.app);
const sample = (name: string) =>
  readFileSync(fileURLToPath(new URL(`../../../scripts/integration-samples/${name}.json`, import.meta.url)), "utf8");

type Created = { integration: { id: number; public_id: string; webhook_path: string }; secret: string };

async function connect(provider: IntegrationProvider, body: Record<string, unknown> = {}): Promise<Created> {
  const res = await api()
    .post("/api/v1/admin/integrations")
    .set(await t.as("alex"))
    .send({ provider, name: `${provider} prod`, serviceId: t.fx.services.checkout, ...body });
  expect(res.status).toBe(201);
  return res.body;
}

// POSTs `body` exactly as given, signed (or not) like the provider would.
function deliver(c: Created, provider: IntegrationProvider, body: string, headers: Record<string, string> = {}, sign = true) {
  return api()
    .post(c.integration.webhook_path)
    .set({ "Content-Type": "application/json", ...(sign ? ADAPTERS[provider].sign(body, c.secret) : {}), ...headers })
    .send(body);
}

const incidents = async () =>
  (await t.deps.pool.query(`SELECT number, title, severity, status, alert_count, service_id, dedup_key FROM incidents ORDER BY id`)).rows;
const alerts = async () =>
  (await t.deps.pool.query(`SELECT title, severity, source, status, dedup_key, service_id, integration_id, metadata FROM alerts ORDER BY id`)).rows;
const deliveries = async (id: number) =>
  (await api().get(`/api/v1/admin/integrations/${id}/deliveries`).set(await t.as("alex"))).body.deliveries as {
    outcome: string;
    http_status: number;
    event: string;
    message: string;
    delivery_id: string | null;
    results: unknown[];
  }[];

describe("integrations admin API", () => {
  it("returns the secret once, never lists it, and is admin-only and tenant-scoped", async () => {
    expect((await api().get("/api/v1/admin/integrations").set(await t.as("sam"))).status).toBe(403);
    const c = await connect("prometheus");
    expect(c.secret).toMatch(/^fl_int_[0-9a-f]{48}$/);
    expect(c.integration).toMatchObject({ provider: "prometheus", enabled: true, service_slug: "checkout-api", default_severity: "high" });
    expect(c.integration.webhook_path).toMatch(/^\/api\/v1\/integrations\/prometheus\/int_[0-9A-Z]{26}$/);

    const list = await api().get("/api/v1/admin/integrations").set(await t.as("alex"));
    expect(list.body.integrations).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain(c.secret);
    expect(list.body.integrations[0].secret_hint).toBe(c.secret.slice(-4));

    const eve = await t.as("eve");
    expect((await api().get("/api/v1/admin/integrations").set(eve)).body.integrations).toEqual([]);
    expect((await api().patch(`/api/v1/admin/integrations/${c.integration.id}`).set(eve).send({ enabled: false })).status).toBe(404);
    expect((await api().get(`/api/v1/admin/integrations/${c.integration.id}/deliveries`).set(eve)).body.deliveries).toEqual([]);
    expect((await api().delete(`/api/v1/admin/integrations/${c.integration.id}`).set(eve)).status).toBe(404);
  });

  it("validates provider, service and secrets", async () => {
    const alex = await t.as("alex");
    const create = (body: Record<string, unknown>) =>
      api().post("/api/v1/admin/integrations").set(alex).send({ provider: "sentry", name: "Sentry", serviceId: t.fx.services.checkout, ...body });
    expect((await create({ provider: "datadog" })).status).toBe(400);
    expect((await create({ serviceId: t.fx.services.other })).status).toBe(400); // another org's service
    expect((await create({ secret: "short" })).status).toBe(400);
    expect((await create({ config: { unknownOption: true } })).status).toBe(400);
    const own = await create({ secret: "sentry-client-secret-0123456789abcdef" });
    expect(own.status).toBe(201);
    expect(own.body.secret).toBe("sentry-client-secret-0123456789abcdef");
  });

  it("updates, rotates and sets secrets, deletes, and audits each change", async () => {
    const c = await connect("github");
    const alex = await t.as("alex");
    const patched = await api()
      .patch(`/api/v1/admin/integrations/${c.integration.id}`)
      .set(alex)
      .send({ name: "CI", serviceId: t.fx.services.auth, defaultSeverity: "critical", config: { branches: ["main", "release"] } });
    expect(patched.body.integration).toMatchObject({ name: "CI", service_slug: "auth-service", default_severity: "critical", config: { branches: ["main", "release"] } });

    const rotated = await api().post(`/api/v1/admin/integrations/${c.integration.id}/rotate-secret`).set(alex);
    expect(rotated.body.secret).not.toBe(c.secret);
    const old = await deliver(c, "github", sample("github-workflow-failure"), { "X-GitHub-Event": "workflow_run" });
    expect(old.status).toBe(401); // the old secret stops working at once

    const set = await api().put(`/api/v1/admin/integrations/${c.integration.id}/secret`).set(alex).send({ secret: "my-own-github-secret-123456" });
    expect(set.status).toBe(200);
    expect(JSON.stringify(set.body)).not.toContain("my-own-github-secret");

    expect((await api().delete(`/api/v1/admin/integrations/${c.integration.id}`).set(alex)).status).toBe(204);
    const { rows } = await t.deps.pool.query(`SELECT action FROM audit_log WHERE entity_type = 'integration' ORDER BY id`);
    expect(rows.map((r) => r.action)).toEqual([
      "integration.create",
      "integration.update",
      "integration.rotate_secret",
      "integration.set_secret",
      "integration.delete",
    ]);
  });

  it("'Send test' verifies and normalizes a signed sample for every provider without ingesting it", async () => {
    for (const provider of ["prometheus", "grafana", "sentry", "github"] as const) {
      const c = await connect(provider);
      const res = await api().post(`/api/v1/admin/integrations/${c.integration.id}/test`).set(await t.as("alex"));
      expect(res.body, provider).toMatchObject({ ok: true, alerts: [expect.objectContaining({ action: "trigger", service: "checkout-api" })] });
      const [log] = await deliveries(c.integration.id);
      expect(log).toMatchObject({ outcome: "test", http_status: 200 });
    }
    expect(await alerts()).toEqual([]);
    expect(await incidents()).toEqual([]);
  });
});

describe("Prometheus Alertmanager", () => {
  it("turns a firing group into alerts and an incident through the normal pipeline", async () => {
    const c = await connect("prometheus");
    const res = await deliver(c, "prometheus", sample("prometheus-firing"));
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ status: "accepted", event: "alertmanager.firing" });
    expect(res.body.alerts).toEqual([
      expect.objectContaining({ deduplicationKey: "prometheus:c5f0a1b2d3e4f567", decision: "incident_created", incidentNumber: 1, service: "checkout-api" }),
      // route_by_service is off: the auth-service alert also lands on the integration's service
      expect.objectContaining({ deduplicationKey: "prometheus:9a8b7c6d5e4f3a21", service: "checkout-api" }),
    ]);
    const [first] = await alerts();
    expect(first).toMatchObject({
      title: "HighErrorRate: 5xx rate above 5% for 5 minutes",
      severity: "critical",
      source: "prometheus",
      integration_id: c.integration.id,
    });
    expect(first.metadata).toMatchObject({ labels: { instance: "checkout-7d9f:8080" }, runbookURL: expect.stringContaining("runbooks"), integration: c.integration.public_id });
    expect((await incidents())[0]).toMatchObject({ severity: "sev1", status: "triggered" });

    const [log] = await deliveries(c.integration.id);
    expect(log).toMatchObject({ outcome: "accepted", http_status: 202, event: "alertmanager.firing" });
  });

  it("routes by the service label when enabled, within the organization only", async () => {
    const c = await connect("prometheus", { routeByService: true });
    const res = await deliver(c, "prometheus", sample("prometheus-firing"));
    expect(res.body.alerts.map((a: { service: string }) => a.service)).toEqual(["checkout-api", "auth-service"]);

    // A label naming another organization's service falls back to the integration's own.
    const foreign = JSON.parse(sample("prometheus-firing"));
    foreign.alerts = [{ ...foreign.alerts[0], labels: { ...foreign.alerts[0].labels, service: "other-api" }, fingerprint: "ffff" }];
    const res2 = await deliver(c, "prometheus", JSON.stringify(foreign));
    expect(res2.body.alerts[0].service).toBe("checkout-api");
  });

  it("groups repeat notifications into the open incident and resolves it when Alertmanager does", async () => {
    const c = await connect("prometheus");
    const one = JSON.parse(sample("prometheus-firing"));
    one.alerts = [one.alerts[0]];
    const body = JSON.stringify(one);
    await deliver(c, "prometheus", body);
    const repeat = await deliver(c, "prometheus", body); // repeat_interval / retry
    expect(repeat.body.alerts[0]).toMatchObject({ decision: "grouped", incidentNumber: 1 });
    expect(await incidents()).toEqual([expect.objectContaining({ number: 1, alert_count: 2 })]);

    const resolved = await deliver(c, "prometheus", sample("prometheus-resolved"));
    expect(resolved.status).toBe(202);
    expect(resolved.body.alerts[0]).toMatchObject({ action: "resolve", decision: "resolved" });
    // checkout-api has auto-resolve on: no triggered alerts left → incident resolved
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("rejects a missing or wrong bearer secret, and logs the rejection", async () => {
    const c = await connect("prometheus");
    const none = await deliver(c, "prometheus", sample("prometheus-firing"), {}, false);
    expect(none.status).toBe(401);
    const wrong = await deliver(c, "prometheus", sample("prometheus-firing"), { Authorization: "Bearer fl_int_not-the-secret" }, false);
    expect(wrong.status).toBe(401);
    expect(wrong.body.error).toBe("Invalid bearer secret");
    expect(await alerts()).toEqual([]);
    const log = await deliveries(c.integration.id);
    expect(log.map((d) => [d.outcome, d.http_status])).toEqual([
      ["rejected", 401],
      ["rejected", 401],
    ]);
  });
});

describe("Grafana", () => {
  it("accepts an HMAC-signed notification with a timestamp", async () => {
    const c = await connect("grafana");
    const res = await deliver(c, "grafana", sample("grafana-firing"));
    expect(res.status).toBe(202);
    expect(res.body.alerts[0]).toMatchObject({ deduplicationKey: "grafana:57c6d9296de2ad39", decision: "incident_created" });
    const [alert] = await alerts();
    expect(alert).toMatchObject({ severity: "high", source: "grafana" });
    expect(alert.metadata).toMatchObject({ dashboardURL: "http://grafana:3000/d/checkout-db", values: { B: 0.98 } });
  });

  it("also accepts the secret as Authorization credentials", async () => {
    const c = await connect("grafana");
    const res = await deliver(c, "grafana", sample("grafana-firing"), { Authorization: `Bearer ${c.secret}` }, false);
    expect(res.status).toBe(202);
  });

  it("rejects tampered bodies and stale timestamps", async () => {
    const c = await connect("grafana");
    const body = sample("grafana-firing");
    const headers = ADAPTERS.grafana.sign(body, c.secret);
    const tampered = await deliver(c, "grafana", body.replace("checkout-api", "auth-service"), headers, false);
    expect(tampered.status).toBe(401);
    const stale = Math.floor(Date.now() / 1000) - 3600;
    const old = await deliver(c, "grafana", body, ADAPTERS.grafana.sign(body, c.secret, stale), false);
    expect(old.status).toBe(401);
    expect(old.body.error).toMatch(/5-minute window/);
    expect(await alerts()).toEqual([]);
  });
});

describe("Sentry", () => {
  const headers = (resource: string, requestId = crypto.randomUUID()) => ({ "Sentry-Hook-Resource": resource, "Request-ID": requestId });

  it("creates an incident for a new issue, groups its events, and resolves with the issue", async () => {
    const c = await connect("sentry");
    const created = await deliver(c, "sentry", sample("sentry-issue-created"), headers("issue"));
    expect(created.status).toBe(202);
    expect(created.body.alerts[0]).toMatchObject({ deduplicationKey: "sentry:issue:1170820242", decision: "incident_created" });

    const event = await deliver(c, "sentry", sample("sentry-event-alert"), headers("event_alert"));
    expect(event.body.alerts[0]).toMatchObject({ decision: "grouped", incidentNumber: 1 });
    const all = await alerts();
    expect(all[0]).toMatchObject({ severity: "high", source: "sentry" }); // level "error"
    expect(all[1]).toMatchObject({ severity: "critical" }); // level "fatal"
    expect(all[1].metadata).toMatchObject({ environment: "production", release: "checkout-api@4.2.0", rule: "Payment errors in production" });

    const resolved = await deliver(c, "sentry", sample("sentry-issue-resolved"), headers("issue"));
    expect(resolved.body.alerts[0]).toMatchObject({ decision: "resolved" });
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("replays a retried delivery (same Request-ID) instead of recording it twice", async () => {
    const c = await connect("sentry");
    const h = headers("issue", "3f1c9a3e-6a0c-4c0b-9d3c-2b1a0f9e8d7c");
    const first = await deliver(c, "sentry", sample("sentry-issue-created"), h);
    const retry = await deliver(c, "sentry", sample("sentry-issue-created"), h);
    expect(retry.status).toBe(202);
    expect(retry.body.alerts[0]).toMatchObject({ replayed: true, incidentNumber: first.body.alerts[0].incidentNumber });
    expect(retry.body.message).toMatch(/replayed/);
    expect(await alerts()).toHaveLength(1);
    const [log] = await deliveries(c.integration.id);
    expect(log.delivery_id).toBe("3f1c9a3e-6a0c-4c0b-9d3c-2b1a0f9e8d7c");
  });

  it("handles metric alerts and ignores actions that need no page", async () => {
    const c = await connect("sentry");
    const metric = await deliver(c, "sentry", sample("sentry-metric-alert"), headers("metric_alert"));
    expect(metric.body.alerts[0]).toMatchObject({ deduplicationKey: "sentry:metric:211", decision: "incident_created" });
    expect((await alerts())[0]).toMatchObject({ title: "Critical: Checkout failure rate", severity: "critical" });

    const assigned = JSON.parse(sample("sentry-issue-created"));
    assigned.action = "assigned";
    const res = await deliver(c, "sentry", JSON.stringify(assigned), headers("issue"));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "ignored", alerts: [] });
    const installation = await deliver(c, "sentry", JSON.stringify({ action: "created", data: {} }), headers("installation"));
    expect(installation.body.status).toBe("ignored");
  });

  it("rejects a missing or invalid signature", async () => {
    const c = await connect("sentry", { secret: "sentry-client-secret-0123456789abcdef" });
    const unsigned = await deliver(c, "sentry", sample("sentry-issue-created"), headers("issue"), false);
    expect(unsigned.status).toBe(401);
    const forged = await deliver(c, "sentry", sample("sentry-issue-created"), { ...headers("issue"), "Sentry-Hook-Signature": "a".repeat(64) }, false);
    expect(forged.status).toBe(401);
    expect(await alerts()).toEqual([]);
  });
});

describe("GitHub Actions", () => {
  const event = (kind: string, delivery = crypto.randomUUID()) => ({ "X-GitHub-Event": kind, "X-GitHub-Delivery": delivery });

  it("answers the ping and opens an incident for a failed run on the default branch", async () => {
    const c = await connect("github");
    const ping = await deliver(c, "github", sample("github-ping"), event("ping"));
    expect(ping.status).toBe(200);
    expect(ping.body).toMatchObject({ status: "ignored", event: "ping" });

    const failed = await deliver(c, "github", sample("github-workflow-failure"), event("workflow_run"));
    expect(failed.status).toBe(202);
    expect(failed.body.alerts[0]).toMatchObject({
      deduplicationKey: "github:acme/checkout-api:161335:main",
      decision: "incident_created",
    });
    const [alert] = await alerts();
    expect(alert).toMatchObject({ title: "CI failed: Deploy on acme/checkout-api@main", source: "github-actions", severity: "high" });
    expect(alert.metadata).toMatchObject({ commit: "3f9a1c27e5d84b0c9a6f12e7d0b4c8a9e1f23456", runNumber: 412, actor: "riley" });
  });

  it("treats a redelivery (same X-GitHub-Delivery) as a replay, and the next green run as a resolve", async () => {
    const c = await connect("github");
    const h = event("workflow_run", "72d3162e-cc78-11e3-81ab-4c9367dc0958");
    await deliver(c, "github", sample("github-workflow-failure"), h);
    const again = await deliver(c, "github", sample("github-workflow-failure"), h);
    expect(again.body.alerts[0].replayed).toBe(true);
    expect(await alerts()).toHaveLength(1);

    const green = await deliver(c, "github", sample("github-workflow-success"), event("workflow_run"));
    expect(green.body.alerts[0]).toMatchObject({ action: "resolve", decision: "resolved" });
    expect((await incidents())[0].status).toBe("resolved");
  });

  it("ignores other branches, unfinished runs and unrelated events", async () => {
    const c = await connect("github");
    const branch = JSON.parse(sample("github-workflow-failure"));
    branch.workflow_run.head_branch = "feature/new-checkout";
    const feature = await deliver(c, "github", JSON.stringify(branch), event("workflow_run"));
    expect(feature.body).toMatchObject({ status: "ignored", message: expect.stringContaining("not watched") });

    const running = JSON.parse(sample("github-workflow-failure"));
    running.action = "in_progress";
    expect((await deliver(c, "github", JSON.stringify(running), event("workflow_run"))).body.status).toBe("ignored");
    expect((await deliver(c, "github", JSON.stringify({ action: "opened" }), event("issues"))).body.status).toBe("ignored");
    expect(await alerts()).toEqual([]);

    // Configured branches replace the default-branch rule.
    await api().patch(`/api/v1/admin/integrations/${c.integration.id}`).set(await t.as("alex")).send({ config: { branches: ["feature/new-checkout"] } });
    expect((await deliver(c, "github", JSON.stringify(branch), event("workflow_run"))).status).toBe(202);
  });

  it("rejects unsigned and wrongly signed deliveries", async () => {
    const c = await connect("github");
    const body = sample("github-workflow-failure");
    expect((await deliver(c, "github", body, event("workflow_run"), false)).status).toBe(401);
    const wrong = await deliver(c, "github", body, { ...event("workflow_run"), ...ADAPTERS.github.sign(body, "not-the-secret-at-all") }, false);
    expect(wrong.status).toBe(401);
    expect(await alerts()).toEqual([]);
  });
});

describe("receiver edge cases", () => {
  it("404s unknown providers and integrations, including a real id under the wrong provider", async () => {
    const c = await connect("github");
    expect((await api().post("/api/v1/integrations/datadog/int_01JA5Q3M7W8X9Y0Z1A2B3C4D5E").send("{}")).status).toBe(404);
    expect((await api().post("/api/v1/integrations/constructor/x").send("{}")).status).toBe(404);
    expect((await api().post("/api/v1/integrations/github/int_01JA5Q3M7W8X9Y0Z1A2B3C4D5E").send("{}")).status).toBe(404);
    expect((await api().post("/api/v1/integrations/github/not-an-id").send("{}")).status).toBe(404);
    const wrongProvider = c.integration.webhook_path.replace("/github/", "/sentry/");
    expect((await api().post(wrongProvider).send("{}")).status).toBe(404);
  });

  it("rejects malformed JSON and payloads that aren't the provider's format, after checking the signature", async () => {
    const c = await connect("prometheus");
    const broken = await deliver(c, "prometheus", '{"status": "firing", "alerts": [');
    expect(broken.status).toBe(400);
    expect(broken.body.error).toBe("Malformed JSON body");
    const wrongShape = await deliver(c, "prometheus", JSON.stringify({ status: "on fire", alerts: [] }));
    expect(wrongShape.status).toBe(400);
    expect(wrongShape.body.error).toMatch(/Not a valid prometheus webhook payload/);

    const g = await connect("github");
    const noRepo = await deliver(g, "github", JSON.stringify({ action: "completed", workflow_run: { id: 1 } }), { "X-GitHub-Event": "workflow_run" });
    expect(noRepo.status).toBe(400);
    expect(await alerts()).toEqual([]);
    expect((await deliveries(c.integration.id)).map((d) => d.http_status)).toEqual([400, 400]);
  });

  it("refuses deliveries to a disabled integration", async () => {
    const c = await connect("prometheus");
    await api().patch(`/api/v1/admin/integrations/${c.integration.id}`).set(await t.as("alex")).send({ enabled: false });
    const res = await deliver(c, "prometheus", sample("prometheus-firing"));
    expect(res.status).toBe(403);
    expect(await alerts()).toEqual([]);
    const list = await api().get("/api/v1/admin/integrations").set(await t.as("alex"));
    expect(list.body.integrations[0].last_delivery).toMatchObject({ outcome: "rejected", httpStatus: 403 });
  });

  it("uses the service's alert rules and maintenance like any other alert", async () => {
    const c = await connect("prometheus");
    await t.deps.pool.query(`UPDATE services SET status = 'maintenance' WHERE id = $1`, [t.fx.services.checkout]);
    const res = await deliver(c, "prometheus", sample("prometheus-firing"));
    expect(res.body.alerts.map((a: { decision: string }) => a.decision)).toEqual(["maintenance", "maintenance"]);
    expect(await incidents()).toEqual([]);
  });

  it("answers 503 when Postgres is down so the provider retries, and the retry succeeds", async () => {
    const c = await connect("github");
    const h = { "X-GitHub-Event": "workflow_run", "X-GitHub-Delivery": "retry-me-1" };
    const unavailable = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5435"), { code: "ECONNREFUSED" });
    // Fail the next transaction's checkout (pool.query also calls connect,
    // with a callback: leave those alone).
    const pool = t.deps.pool;
    const original = pool.connect.bind(pool);
    let failed = false;
    const spy = vi.spyOn(pool, "connect").mockImplementation(((cb?: never) => {
      if (cb || failed) return original(cb as never);
      failed = true;
      return Promise.reject(unavailable);
    }) as never);
    const down = await deliver(c, "github", sample("github-workflow-failure"), h);
    spy.mockRestore();
    expect(down.status).toBe(503);
    expect(down.headers["retry-after"]).toBe("5");
    expect(await alerts()).toEqual([]);

    const retry = await deliver(c, "github", sample("github-workflow-failure"), h);
    expect(retry.status).toBe(202);
    expect(retry.body.alerts[0]).toMatchObject({ decision: "incident_created" });
    expect((await deliveries(c.integration.id)).map((d) => [d.outcome, d.http_status])).toEqual([
      ["accepted", 202],
      ["failed", 503],
    ]);
  });

  it("locks out an IP after repeated bad signatures", async () => {
    const c = await connect("prometheus");
    for (let i = 0; i < 20; i++) {
      await deliver(c, "prometheus", "{}", { Authorization: "Bearer wrong" }, false);
    }
    const locked = await deliver(c, "prometheus", sample("prometheus-firing"));
    expect(locked.status).toBe(429);
  });

  it("keeps only the latest 100 deliveries per integration", async () => {
    const c = await connect("github");
    await t.deps.pool.query(
      `INSERT INTO integration_deliveries (integration_id, organization_id, event, outcome, http_status)
       SELECT $1, $2, 'ping', 'ignored', 200 FROM generate_series(1, 120)`,
      [c.integration.id, t.fx.orgs.acme]
    );
    await deliver(c, "github", sample("github-ping"), { "X-GitHub-Event": "ping" });
    const { rows } = await t.deps.pool.query(`SELECT count(*)::int AS n FROM integration_deliveries WHERE integration_id = $1`, [c.integration.id]);
    expect(rows[0].n).toBe(100);
  });

  it("shows integration alerts in the alert feed like any other", async () => {
    const c = await connect("sentry");
    await deliver(c, "sentry", sample("sentry-issue-created"), { "Sentry-Hook-Resource": "issue" });
    const feed = await api().get("/api/v1/alerts").set(await t.as("sam"));
    expect(feed.body.alerts[0]).toMatchObject({ source: "sentry", incident_number: 1, api_key_prefix: null });
  });
});
