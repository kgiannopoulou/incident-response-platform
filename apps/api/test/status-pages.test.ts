import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_KEYS } from "@irp/database/testing";
import { SUBSCRIBER_CONFIRM_PURPOSE, SUBSCRIBER_UNSUBSCRIBE_PURPOSE } from "@irp/shared";
import { signToken } from "@irp/shared/crypto";
import { createApp } from "../src/app";
import { createTestContext, type TestContext } from "./helpers";

// Public status pages: configuration (admin-only, tenant-scoped), how
// service state is derived, publishing incidents / updates / maintenance,
// subscribers, and — above all — that nothing internal ever reaches the
// public endpoints.

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const api = () => request(t.app);
const pub = (path: string) => api().get(`/api/public/status/${path}`);

// A 1×1 PNG.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

// Acme's page "acme" showing Checkout API as "Payments" and Auth Service as
// "Login", published.
async function publishedPage(options: { autoStatus?: boolean } = {}) {
  const alex = await t.as("alex");
  const { body } = await api()
    .post("/api/v1/status-pages")
    .set(alex)
    .send({ name: "Acme Status", slug: "acme", description: "Live health of Acme" })
    .expect(201);
  const id = body.statusPage.id as number;
  await api()
    .put(`/api/v1/status-pages/${id}/services`)
    .set(alex)
    .send({
      services: [
        { serviceId: t.fx.services.checkout, displayName: "Payments", description: "Card payments" },
        { serviceId: t.fx.services.auth, displayName: "Login" },
      ],
    })
    .expect(200);
  await api()
    .patch(`/api/v1/status-pages/${id}`)
    .set(alex)
    .send({ published: true, autoStatus: options.autoStatus ?? true })
    .expect(200);
  const { body: detail } = await api().get(`/api/v1/status-pages/${id}`).set(alex).expect(200);
  const svc = (name: string) => detail.services.find((s: { displayName: string }) => s.displayName === name).id as number;
  return { id, alex, payments: svc("Payments"), login: svc("Login") };
}

async function declare(severity: string, serviceId = t.fx.services.checkout, title = "Checkout slow") {
  const { body } = await api().post("/api/v1/incidents").set(await t.as("alex")).send({ title, severity, serviceId }).expect(201);
  return body.incident.number as number;
}

const statusOf = async (name: string) => {
  const { body } = await pub("acme").expect(200);
  return body.services.find((s: { name: string }) => s.name === name).status as string;
};

describe("configuration", () => {
  it("lets admins create, configure and publish a page; unpublished pages are invisible", async () => {
    const alex = await t.as("alex");
    const { body } = await api().post("/api/v1/status-pages").set(alex).send({ name: "Acme Status", slug: "acme" }).expect(201);
    expect(body.statusPage).toMatchObject({ slug: "acme", published: false, autoStatus: true });
    await pub("acme").expect(404);

    await api().patch(`/api/v1/status-pages/${body.statusPage.id}`).set(alex).send({ published: true, supportUrl: "https://help.acme.test" }).expect(200);
    const { body: page } = await pub("acme").expect(200);
    expect(page.page).toEqual({
      name: "Acme Status",
      slug: "acme",
      description: "",
      logo: null,
      supportUrl: "https://help.acme.test",
      subscriptionsEnabled: true,
    });
    expect(page.services).toEqual([]);
    expect(page.status).toEqual({ indicator: "operational", description: "All systems operational" });

    const { rows } = await t.deps.pool.query(`SELECT action FROM audit_log WHERE entity_type = 'status_page' ORDER BY id`);
    expect(rows.map((r) => r.action)).toEqual(["status_page.create", "status_page.update"]);
  });

  it("shows only the services an admin selected, under their public names, in order", async () => {
    await publishedPage();
    const { body } = await pub("acme").expect(200);
    expect(body.services.map((s: { name: string; description: string }) => [s.name, s.description])).toEqual([
      ["Payments", "Card payments"],
      ["Login", ""],
    ]);
    expect(body.services[0].days).toHaveLength(90);
    expect(body.services[0].uptimePercent).toBe(100);
  });

  it("is admin-only: responders can't create or configure pages", async () => {
    const { id } = await publishedPage();
    const sam = await t.as("sam");
    await api().post("/api/v1/status-pages").set(sam).send({ name: "Mine", slug: "mine" }).expect(403);
    await api().patch(`/api/v1/status-pages/${id}`).set(sam).send({ published: false }).expect(403);
    await api().put(`/api/v1/status-pages/${id}/services`).set(sam).send({ services: [] }).expect(403);
    await api().put(`/api/v1/status-pages/${id}/logo`).set(sam).send({ dataUrl: `data:image/png;base64,${PNG.toString("base64")}` }).expect(403);
    await api().delete(`/api/v1/status-pages/${id}`).set(sam).expect(403);
    // ...but can read them (to publish updates).
    await api().get(`/api/v1/status-pages/${id}`).set(sam).expect(200);
  });

  it("validates slugs and keeps them unique across organizations", async () => {
    await publishedPage();
    const alex = await t.as("alex");
    await api().post("/api/v1/status-pages").set(alex).send({ name: "x", slug: "Not A Slug!" }).expect(400);
    await api().post("/api/v1/status-pages").set(alex).send({ name: "x", slug: "-acme" }).expect(400);
    const eve = await t.as("eve");
    const taken = await api().post("/api/v1/status-pages").set(eve).send({ name: "Other", slug: "acme" });
    expect(taken.status).toBe(409);
    expect(taken.body.error).toMatch(/already taken/);
  });

  it("accepts PNG / JPEG / WebP logos by their bytes and refuses SVG and oversized files", async () => {
    const { id, alex } = await publishedPage();
    const put = (dataUrl: string) => api().put(`/api/v1/status-pages/${id}/logo`).set(alex).send({ dataUrl });
    // The bytes decide: a PNG labelled as JPEG is stored as PNG.
    const ok = await put(`data:image/jpeg;base64,${PNG.toString("base64")}`).expect(200);
    expect(ok.body.statusPage.logo).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
    expect((await pub("acme")).body.page.logo).toBe(`data:image/png;base64,${PNG.toString("base64")}`);

    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>`).toString("base64");
    expect((await put(`data:image/svg+xml;base64,${svg}`)).status).toBe(400);
    expect((await put(`data:image/png;base64,${svg}`)).status).toBe(400);
    const big = Buffer.concat([PNG, Buffer.alloc(70_000)]).toString("base64");
    expect((await put(`data:image/png;base64,${big}`)).status).toBe(400);
    expect((await put("https://evil.test/logo.png")).status).toBe(400);

    await api().delete(`/api/v1/status-pages/${id}/logo`).set(alex).expect(204);
    expect((await pub("acme")).body.page.logo).toBeNull();
  });

  it("keeps organizations apart", async () => {
    const { id, payments } = await publishedPage();
    const eve = await t.as("eve");
    // Another organization's page doesn't exist for Eve.
    await api().get(`/api/v1/status-pages/${id}`).set(eve).expect(404);
    await api().patch(`/api/v1/status-pages/${id}`).set(eve).send({ published: false }).expect(404);
    await api().put(`/api/v1/status-pages/${id}/services`).set(eve).send({ services: [] }).expect(404);
    await api().get(`/api/v1/status-pages/${id}/subscribers`).set(eve).expect(404);
    await api()
      .post(`/api/v1/status-pages/${id}/incidents`)
      .set(eve)
      .send({ title: "x", impact: "major_outage", message: "x", serviceIds: [payments] })
      .expect(404);
    expect((await api().get("/api/v1/status-pages").set(eve)).body.statusPages).toEqual([]);

    // Eve's own page can't show Acme's services or publish Acme's incidents.
    const { body } = await api().post("/api/v1/status-pages").set(eve).send({ name: "Other", slug: "other" }).expect(201);
    await api()
      .put(`/api/v1/status-pages/${body.statusPage.id}/services`)
      .set(eve)
      .send({ services: [{ serviceId: t.fx.services.checkout, displayName: "Stolen" }] })
      .expect(404);
    const number = await declare("sev1");
    await api()
      .put(`/api/v1/status-pages/${body.statusPage.id}/services`)
      .set(eve)
      .send({ services: [{ serviceId: t.fx.services.other, displayName: "Other API" }] })
      .expect(200);
    const { body: own } = await api().get(`/api/v1/status-pages/${body.statusPage.id}`).set(eve).expect(200);
    await api()
      .post(`/api/v1/status-pages/${body.statusPage.id}/incidents`)
      .set(eve)
      .send({ incidentNumber: number, title: "x", impact: "major_outage", message: "x", serviceIds: [own.services[0].id] })
      .expect(404);
    // Nor reference another page's services.
    await api()
      .post(`/api/v1/status-pages/${body.statusPage.id}/incidents`)
      .set(eve)
      .send({ title: "x", impact: "major_outage", message: "x", serviceIds: [payments] })
      .expect(400);
    // Acme's open SEV1 doesn't touch Eve's page.
    await api().patch(`/api/v1/status-pages/${body.statusPage.id}`).set(eve).send({ published: true }).expect(200);
    expect((await pub("other")).body.status.indicator).toBe("operational");
  });
});

describe("public service state", () => {
  it("follows open incidents by severity and state when automatic status is on", async () => {
    await publishedPage();
    expect(await statusOf("Payments")).toBe("operational");
    const number = await declare("sev1");
    expect(await statusOf("Payments")).toBe("major_outage");
    expect(await statusOf("Login")).toBe("operational");
    expect((await pub("acme")).body.status).toEqual({ indicator: "major_outage", description: "Major system outage" });

    const alex = await t.as("alex");
    await api().post(`/api/v1/incidents/${number}/acknowledge`).set(alex).expect(200);
    expect(await statusOf("Payments")).toBe("major_outage");
    await api().post(`/api/v1/incidents/${number}/status`).set(alex).send({ status: "investigating" }).expect(200);
    await api().post(`/api/v1/incidents/${number}/status`).set(alex).send({ status: "mitigated" }).expect(200);
    expect(await statusOf("Payments")).toBe("degraded_performance");
    await api().post(`/api/v1/incidents/${number}/status`).set(alex).send({ status: "resolved" }).expect(200);
    expect(await statusOf("Payments")).toBe("operational");

    await declare("sev2", t.fx.services.auth);
    expect(await statusOf("Login")).toBe("partial_outage");
    await declare("sev4");
    expect(await statusOf("Payments")).toBe("operational");
    // An incident on a service that isn't on the page changes nothing.
    expect((await pub("acme")).body.status.indicator).toBe("partial_outage");
  });

  it("shows the Services page's maintenance toggle as under maintenance", async () => {
    await publishedPage();
    await api().patch(`/api/v1/services/${t.fx.services.auth}`).set(await t.as("alex")).send({ maintenance: true }).expect(200);
    expect(await statusOf("Login")).toBe("under_maintenance");
  });

  it("ignores internal incidents when automatic status is off", async () => {
    await publishedPage({ autoStatus: false });
    await declare("sev1");
    expect(await statusOf("Payments")).toBe("operational");
  });
});

describe("publishing incidents", () => {
  it("publishes a customer-facing incident linked to an internal one, with updates through resolution", async () => {
    const { id, payments } = await publishedPage({ autoStatus: false });
    const number = await declare("sev2");
    const sam = await t.as("sam");
    const { body } = await api()
      .post(`/api/v1/status-pages/${id}/incidents`)
      .set(sam)
      .send({ incidentNumber: number, title: "Card payments failing", impact: "partial_outage", message: "We are investigating.", serviceIds: [payments] })
      .expect(201);
    const postId = body.post.id as string;
    expect(postId).toMatch(/^spi_/);
    expect(body.post).toMatchObject({ incidentNumber: number, status: "investigating", affectedServices: ["Payments"] });
    expect(body.post.updates[0]).toMatchObject({ status: "investigating", author: "Sam" });

    const { body: page } = await pub("acme").expect(200);
    expect(page.status.indicator).toBe("partial_outage");
    expect(page.services[0].status).toBe("partial_outage");
    expect(page.activeIncidents).toHaveLength(1);
    expect(page.activeIncidents[0]).toMatchObject({ id: postId, title: "Card payments failing", impact: "partial_outage", status: "investigating" });

    // Updates move the post; one raises the impact.
    await api()
      .post(`/api/v1/status-pages/${id}/posts/${postId}/updates`)
      .set(sam)
      .send({ status: "identified", message: "A bad deploy; rolling back.", impact: "major_outage" })
      .expect(201);
    expect(await statusOf("Payments")).toBe("major_outage");
    await api().post(`/api/v1/status-pages/${id}/posts/${postId}/updates`).set(sam).send({ status: "monitoring", message: "Rolled back." }).expect(201);
    await api().post(`/api/v1/status-pages/${id}/posts/${postId}/updates`).set(sam).send({ status: "resolved", message: "All good." }).expect(201);
    expect(await statusOf("Payments")).toBe("operational");

    const { body: one } = await pub(`acme/incidents/${postId}`).expect(200);
    expect(one.incident.updates.map((u: { status: string }) => u.status)).toEqual(["resolved", "monitoring", "identified", "investigating"]);
    expect(one.incident.resolvedAt).not.toBeNull();

    const { body: list } = await pub("acme/incidents").expect(200);
    expect(list.active).toEqual([]);
    expect(list.recentlyResolved.map((p: { id: string }) => p.id)).toEqual([postId]);
    const { body: history } = await pub("acme/history").expect(200);
    expect(history.months).toHaveLength(1);
    expect(history.months[0].incidents[0].id).toBe(postId);
    const today = history.services[0].days.at(-1);
    expect(today.status).toBe("major_outage");

    // The internal incident's timeline records what customers were told.
    const { body: detail } = await api().get(`/api/v1/incidents/${number}`).set(sam).expect(200);
    const posted = detail.timeline.filter((e: { event_type: string }) => e.event_type === "STATUS_PAGE_UPDATED");
    expect(posted).toHaveLength(4);
    expect(posted[0].message).toBe('Status page "Acme Status" — Investigating: We are investigating.');
    expect(posted[0].actor_name).toBe("Sam");

    const { rows } = await t.deps.pool.query(`SELECT action FROM audit_log WHERE action LIKE 'status_page.%post' OR action = 'status_page.incident_publish'`);
    expect(rows.map((r) => r.action).sort()).toEqual(["status_page.incident_publish", "status_page.update_post", "status_page.update_post", "status_page.update_post"]);
  });

  it("refuses observers, wrong statuses, unknown services and publishing the same incident twice", async () => {
    const { id, payments } = await publishedPage();
    const number = await declare("sev1");
    const jordan = await t.as("jordan");
    await api().post(`/api/v1/incidents/${number}/responders`).set(jordan).send({ role: "observer" }).expect(201);
    const send = (who: Record<string, string>, body: Record<string, unknown>) =>
      api().post(`/api/v1/status-pages/${id}/incidents`).set(who).send({ title: "Down", impact: "major_outage", message: "Looking", serviceIds: [payments], ...body });
    expect((await send(jordan, { incidentNumber: number })).status).toBe(403);
    expect((await send(jordan, { serviceIds: [] })).status).toBe(400);
    expect((await send(jordan, { serviceIds: [999_999] })).status).toBe(400);
    expect((await send(jordan, { impact: "under_maintenance" })).status).toBe(400);
    expect((await send(jordan, { incidentNumber: 9999 })).status).toBe(404);

    const sam = await t.as("sam");
    const { body } = await send(sam, { incidentNumber: number }).expect(201);
    expect((await send(sam, { incidentNumber: number })).status).toBe(409);
    // An incident post can't take maintenance statuses.
    await api().post(`/api/v1/status-pages/${id}/posts/${body.post.id}/updates`).set(sam).send({ status: "completed", message: "x" }).expect(400);
    // Observers of the linked incident can't post updates to it either.
    await api().post(`/api/v1/status-pages/${id}/posts/${body.post.id}/updates`).set(jordan).send({ status: "identified", message: "x" }).expect(403);
    // Only admins take posts down.
    await api().delete(`/api/v1/status-pages/${id}/posts/${body.post.id}`).set(sam).expect(403);
    await api().delete(`/api/v1/status-pages/${id}/posts/${body.post.id}`).set(await t.as("alex")).expect(204);
    await pub(`acme/incidents/${body.post.id}`).expect(404);
  });

  it("announces maintenance windows and shows them while they run", async () => {
    const { id, login } = await publishedPage();
    const alex = await t.as("alex");
    const hour = 3600_000;
    const { body: future } = await api()
      .post(`/api/v1/status-pages/${id}/maintenance`)
      .set(alex)
      .send({
        title: "Database upgrade",
        message: "Logins may be slow.",
        scheduledStart: new Date(Date.now() + hour),
        scheduledEnd: new Date(Date.now() + 2 * hour),
        serviceIds: [login],
      })
      .expect(201);
    expect(future.post.status).toBe("scheduled");
    let page = (await pub("acme")).body;
    expect(page.maintenance.map((m: { title: string }) => m.title)).toEqual(["Database upgrade"]);
    expect(page.services[1].status).toBe("operational");

    const { body: now } = await api()
      .post(`/api/v1/status-pages/${id}/maintenance`)
      .set(alex)
      .send({ title: "Cache flush", message: "Now.", scheduledStart: new Date(Date.now() - 60_000), scheduledEnd: new Date(Date.now() + hour), serviceIds: [login] })
      .expect(201);
    expect(now.post.status).toBe("in_progress");
    page = (await pub("acme")).body;
    expect(page.services[1].status).toBe("under_maintenance");
    expect(page.status.indicator).toBe("under_maintenance");
    // A real outage outranks maintenance.
    await declare("sev1", t.fx.services.auth);
    expect(await statusOf("Login")).toBe("major_outage");

    await api().post(`/api/v1/status-pages/${id}/posts/${now.post.id}/updates`).set(alex).send({ status: "completed", message: "Done." }).expect(201);
    await api().post(`/api/v1/status-pages/${id}/posts/${now.post.id}/updates`).set(alex).send({ status: "in_progress", message: "Again" }).expect(409);
    await api()
      .post(`/api/v1/status-pages/${id}/maintenance`)
      .set(alex)
      .send({ title: "Past", message: "x", scheduledStart: new Date(Date.now() - 2 * hour), scheduledEnd: new Date(Date.now() - hour), serviceIds: [login] })
      .expect(400);
  });
});

describe("what the public can see", () => {
  it("never exposes internal incidents, notes, responders or metadata", async () => {
    const { id, payments } = await publishedPage();
    const alex = await t.as("alex");
    const sam = await t.as("sam");
    // Internal world full of secrets.
    await t
      .alert(TEST_KEYS.checkout, {
        title: "SECRET-ALERT pg-primary-eu1 connection pool exhausted",
        severity: "critical",
        source: "prometheus",
        deduplicationKey: "SECRET-DEDUP-KEY",
        metadata: { host: "SECRET-HOST.internal", customer: "SECRET-CUSTOMER-ACCOUNT" },
      })
      .expect(202);
    const { rows: inc } = await t.deps.pool.query(`SELECT number, title FROM incidents ORDER BY id LIMIT 1`);
    const number = inc[0].number as number;
    await api().post(`/api/v1/incidents/${number}/responders`).set(sam).send({ role: "responder" }).expect(201);
    await api().post(`/api/v1/incidents/${number}/notes`).set(sam).send({ message: "SECRET-NOTE customer X caused it" }).expect(201);
    // A second incident nobody published.
    await declare("sev2", t.fx.services.auth, "SECRET-UNPUBLISHED-INCIDENT");

    // What was published, by Sam, about the first.
    const { body } = await api()
      .post(`/api/v1/status-pages/${id}/incidents`)
      .set(sam)
      .send({ incidentNumber: number, title: "Payments degraded", impact: "partial_outage", message: "We're on it.", serviceIds: [payments] })
      .expect(201);
    await api().post(`/api/v1/status-pages/${id}/posts/${body.post.id}/updates`).set(alex).send({ status: "resolved", message: "Fixed." }).expect(201);
    await declare("sev1", t.fx.services.checkout, "SECRET-SECOND-TITLE");

    const responses = await Promise.all(
      ["acme", "acme/incidents", `acme/incidents/${body.post.id}`, "acme/history"].map(async (path) => {
        const res = await pub(path).expect(200);
        return JSON.stringify(res.body);
      })
    );
    const everything = responses.join("\n");
    for (const secret of [
      "SECRET",
      inc[0].title,
      "pg-primary",
      "Checkout API", // internal service name (public name: Payments)
      "Auth Service",
      "checkout-api",
      `INC-${number}`,
      '"number"',
      "incidentNumber",
      "Alex",
      "Sam",
      "@test.dev",
      "author",
      "created_by",
      "organization",
      "service_id",
      "serviceId",
      "severity",
      "sev1",
      "sev2",
      "triggered",
      "acknowledged",
    ]) {
      expect(everything, `public output contains ${secret}`).not.toContain(secret);
    }
    // ...while what was published is there.
    expect(everything).toContain("Payments degraded");
    expect(everything).toContain("We're on it.");
    // The page reflects the unpublished SEV1 only as a state.
    expect((await pub("acme")).body.services[0].status).toBe("major_outage");
  });

  it("treats unpublished pages, other pages' posts and malformed ids as not found", async () => {
    const { id, payments } = await publishedPage();
    const alex = await t.as("alex");
    const { body } = await api()
      .post(`/api/v1/status-pages/${id}/incidents`)
      .set(alex)
      .send({ title: "Down", impact: "major_outage", message: "x", serviceIds: [payments] })
      .expect(201);
    const { body: second } = await api().post("/api/v1/status-pages").set(alex).send({ name: "Internal", slug: "acme-internal" }).expect(201);
    await api().patch(`/api/v1/status-pages/${second.statusPage.id}`).set(alex).send({ published: true }).expect(200);
    await pub(`acme-internal/incidents/${body.post.id}`).expect(404);
    await pub("acme/incidents/1").expect(404);
    await pub("ACME!").expect(404);
    await pub("acme/history?before=not-a-date").expect(400);
    await api().patch(`/api/v1/status-pages/${id}`).set(alex).send({ published: false }).expect(200);
    for (const path of ["acme", "acme/incidents", `acme/incidents/${body.post.id}`, "acme/history"]) await pub(path).expect(404);
    await api().post("/api/public/status/acme/subscribe").send({ email: "a@example.com" }).expect(404);
  });

  it("is public: no session needed, cacheable, and the console API still requires one", async () => {
    await publishedPage();
    const res = await pub("acme").expect(200);
    expect(res.headers["cache-control"]).toMatch(/public/);
    await api().get("/api/v1/status-pages").expect(401);
  });
});

describe("subscribers", () => {
  const subscribe = (email: string) => api().post("/api/public/status/acme/subscribe").send({ email });
  const emails = async () =>
    (
      await t.deps.pool.query<{ kind: string; email: string; status_page_update_id: number | null }>(
        `SELECT e.kind, s.email, e.status_page_update_id FROM status_page_emails e JOIN status_page_subscribers s ON s.id = e.subscriber_id ORDER BY e.id`
      )
    ).rows;
  const subscriberId = async (email: string) =>
    (await t.deps.pool.query(`SELECT id FROM status_page_subscribers WHERE email = $1`, [email])).rows[0].id as number;
  const confirmToken = (s: number, p: number, iat = Date.now()) => signToken("test-secret", SUBSCRIBER_CONFIRM_PURPOSE, { s, p, iat }, 3600);

  it("double opt-in: confirmation first, updates only to confirmed subscribers, unsubscribe stops them", async () => {
    const { id, payments, alex } = await publishedPage();
    const first = await subscribe("Ana@Example.com").expect(202);
    const again = await subscribe("ana@example.com").expect(202);
    // Same answer either way, and no second confirmation within 10 minutes.
    expect(again.body).toEqual(first.body);
    await subscribe("pending@example.com").expect(202);
    expect((await emails()).map((e) => [e.kind, e.email])).toEqual([
      ["confirm", "ana@example.com"],
      ["confirm", "pending@example.com"],
    ]);
    const jobs = await t.deps.queues.notifications.getJobs(["waiting", "delayed", "prioritized"]);
    expect(jobs.filter((j) => j.name === "deliver-status-email")).toHaveLength(2);

    const ana = await subscriberId("ana@example.com");
    await api().post("/api/public/status/acme/subscribers/confirm").send({ token: "garbage-token-value" }).expect(400);
    await api().post("/api/public/status/acme/subscribers/confirm").send({ token: confirmToken(ana, id + 1) }).expect(400);
    await api().post("/api/public/status/acme/subscribers/confirm").send({ token: confirmToken(ana, id) }).expect(200);
    // Already subscribed: no new confirmation.
    await subscribe("ana@example.com").expect(202);
    expect(await emails()).toHaveLength(2);

    const { body } = await api()
      .post(`/api/v1/status-pages/${id}/incidents`)
      .set(alex)
      .send({ title: "Payments down", impact: "major_outage", message: "Investigating", serviceIds: [payments] })
      .expect(201);
    expect((await emails()).filter((e) => e.kind === "update").map((e) => e.email)).toEqual(["ana@example.com"]);
    // notify: false posts quietly.
    await api().post(`/api/v1/status-pages/${id}/posts/${body.post.id}/updates`).set(alex).send({ status: "identified", message: "x", notify: false }).expect(201);
    expect((await emails()).filter((e) => e.kind === "update")).toHaveLength(1);

    const unsubscribe = signToken("test-secret", SUBSCRIBER_UNSUBSCRIBE_PURPOSE, { s: ana, p: id }, 3600);
    await api().post("/api/public/status/acme/subscribers/unsubscribe").send({ token: unsubscribe }).expect(200);
    await api().post(`/api/v1/status-pages/${id}/posts/${body.post.id}/updates`).set(alex).send({ status: "resolved", message: "Fixed" }).expect(201);
    expect((await emails()).filter((e) => e.kind === "update")).toHaveLength(1);
    // A confirmation link from before the unsubscribe doesn't undo it.
    await api().post("/api/public/status/acme/subscribers/confirm").send({ token: confirmToken(ana, id, Date.now() - 60_000) }).expect(400);

    const { body: subs } = await api().get(`/api/v1/status-pages/${id}/subscribers`).set(alex).expect(200);
    expect(subs.subscribers.map((s: { email: string; state: string }) => [s.email, s.state]).sort()).toEqual([
      ["ana@example.com", "unsubscribed"],
      ["pending@example.com", "pending"],
    ]);
    // Subscriber addresses are an admin matter.
    await api().get(`/api/v1/status-pages/${id}/subscribers`).set(await t.as("sam")).expect(403);
  });

  it("refuses bad addresses, honours the page setting and limits requests per client", async () => {
    const { id, alex } = await publishedPage();
    await subscribe("not-an-email").expect(400);
    await api().patch(`/api/v1/status-pages/${id}`).set(alex).send({ subscriptionsEnabled: false }).expect(200);
    await subscribe("a@example.com").expect(403);
    expect((await pub("acme")).body.page.subscriptionsEnabled).toBe(false);

    await api().patch(`/api/v1/status-pages/${id}`).set(alex).send({ subscriptionsEnabled: true }).expect(200);
    const limited = createApp({ ...t.deps, statusSubscribeLimit: 2 });
    const send = (n: number) => request(limited).post("/api/public/status/acme/subscribe").send({ email: `s${n}@example.com` });
    expect((await send(1)).status).toBe(202);
    expect((await send(2)).status).toBe(202);
    expect((await send(3)).status).toBe(429);
  });
});
