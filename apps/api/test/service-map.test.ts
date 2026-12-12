import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestContext, type TestContext } from "./helpers";

// The service dependency map: managing dependencies (admin-only, tenant
// ownership, no self-dependencies, duplicates or cycles, safe under
// concurrency), the graph with possible impact, an incident's blast radius,
// deleted services and large graphs.

let t: TestContext;
beforeAll(async () => {
  t = await createTestContext();
});
afterAll(() => t.close());
beforeEach(() => t.reset());

const api = () => request(t.app);
const deps = (serviceId: number) => `/api/v1/services/${serviceId}/dependencies`;

async function service(name: string, org = t.fx.orgs.acme) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const { rows } = await t.deps.pool.query<{ id: number }>(`INSERT INTO services (organization_id, name, slug) VALUES ($1, $2, $3) RETURNING id`, [org, name, slug]);
  return rows[0]!.id;
}

// POST a dependency as Alex (admin) and expect a status.
async function link(from: number, to: number, status: number, body: Record<string, unknown> = {}) {
  return api().post(deps(from)).set(await t.as("alex")).send({ dependsOnServiceId: to, ...body }).expect(status);
}

async function declare(severity: string, serviceId: number) {
  const { body } = await api().post("/api/v1/incidents").set(await t.as("alex")).send({ title: "Something broke", severity, serviceId }).expect(201);
  return body.incident.number as number;
}

describe("managing dependencies", () => {
  it("admins add, change and remove them; everyone in the organization reads them; changes are audited", async () => {
    const { checkout, auth } = t.fx.services;
    const added = await link(checkout, auth, 201, { kind: "auth", criticality: "hard", description: "Validates session tokens" });
    expect(added.body.dependency).toMatchObject({ id: auth, slug: "auth-service", kind: "auth", criticality: "hard", description: "Validates session tokens" });
    const dependencyId = added.body.dependency.dependencyId as number;

    const sam = await t.as("sam");
    const fromCheckout = await api().get(deps(checkout)).set(sam).expect(200);
    expect(fromCheckout.body.dependsOn).toEqual([expect.objectContaining({ dependencyId, slug: "auth-service", kind: "auth", status: "operational" })]);
    expect(fromCheckout.body.dependents).toEqual([]);
    const fromAuth = await api().get(deps(auth)).set(sam).expect(200);
    expect(fromAuth.body.dependents).toEqual([expect.objectContaining({ dependencyId, slug: "checkout-api" })]);

    const patched = await api().patch(`${deps(checkout)}/${dependencyId}`).set(await t.as("alex")).send({ criticality: "soft" }).expect(200);
    expect(patched.body.dependsOn[0]).toMatchObject({ criticality: "soft", kind: "auth" });

    // Responders read but don't change the map.
    await api().post(deps(checkout)).set(sam).send({ dependsOnServiceId: auth }).expect(403);
    await api().patch(`${deps(checkout)}/${dependencyId}`).set(sam).send({ kind: "api" }).expect(403);
    await api().delete(`${deps(checkout)}/${dependencyId}`).set(sam).expect(403);

    await api().delete(`${deps(checkout)}/${dependencyId}`).set(await t.as("alex")).expect(204);
    await api().delete(`${deps(checkout)}/${dependencyId}`).set(await t.as("alex")).expect(404);
    expect((await api().get(deps(checkout)).set(sam)).body.dependsOn).toEqual([]);

    const { rows } = await t.deps.pool.query(`SELECT action, details FROM audit_log WHERE action LIKE 'service.dependency%' ORDER BY id`);
    expect(rows.map((r) => r.action)).toEqual(["service.dependency_added", "service.dependency_updated", "service.dependency_removed"]);
    expect(rows[0].details).toMatchObject({ dependencyId, dependsOn: "auth-service", kind: "auth" });
  });

  it("refuses self-dependencies, duplicates, unknown kinds and too many dependencies", async () => {
    const { checkout, auth } = t.fx.services;
    expect((await link(checkout, checkout, 400)).body.error).toMatch(/itself/);
    const first = await link(checkout, auth, 201);
    const dup = await link(checkout, auth, 409);
    expect(dup.body).toMatchObject({ error: "Checkout API already depends on Auth Service", dependencyId: first.body.dependency.dependencyId });
    await link(checkout, auth, 400, { kind: "telepathy" });
    await link(checkout, auth, 400, { description: "x".repeat(201) });
    await api().patch(`${deps(checkout)}/${first.body.dependency.dependencyId}`).set(await t.as("alex")).send({}).expect(400);

    const many = await Promise.all(Array.from({ length: 49 }, (_, i) => service(`Backend ${i}`)));
    await t.deps.pool.query(
      `INSERT INTO service_dependencies (organization_id, service_id, depends_on_service_id) SELECT $1, $2, unnest($3::int[])`,
      [t.fx.orgs.acme, checkout, many]
    );
    expect((await link(checkout, await service("One too many"), 400)).body.error).toMatch(/at most 50/);
  });

  it("only ever links services of the caller's organization", async () => {
    const { checkout, auth, other } = t.fx.services;
    const eve = await t.as("eve");
    await link(checkout, other, 404); // a foreign target looks like a missing one
    await api().post(deps(other)).set(await t.as("alex")).send({ dependsOnServiceId: checkout }).expect(404);
    await api().post(deps(checkout)).set(eve).send({ dependsOnServiceId: auth }).expect(404);
    await api().get(deps(checkout)).set(eve).expect(404);

    const { body } = await link(checkout, auth, 201);
    const id = body.dependency.dependencyId;
    await api().delete(`${deps(checkout)}/${id}`).set(eve).expect(404);
    await api().patch(`${deps(checkout)}/${id}`).set(eve).send({ kind: "api" }).expect(404);
    // The dependency belongs to checkout: addressing it through another service fails.
    await api().delete(`${deps(auth)}/${id}`).set(await t.as("alex")).expect(404);
    await api().get(`/api/v1/services/${checkout}`).set(eve).expect(404);

    // And the database refuses a cross-organization edge even without the API.
    await expect(
      t.deps.pool.query(`INSERT INTO service_dependencies (organization_id, service_id, depends_on_service_id) VALUES ($1, $2, $3)`, [t.fx.orgs.acme, checkout, other])
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      t.deps.pool.query(`INSERT INTO service_dependencies (organization_id, service_id, depends_on_service_id) VALUES ($1, $2, $2)`, [t.fx.orgs.acme, checkout])
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses cycles, naming the loop, through both POST and PUT", async () => {
    const { checkout, auth } = t.fx.services;
    const db = await service("Postgres");
    await link(checkout, auth, 201);
    await link(auth, db, 201);
    const loop = await link(db, checkout, 409);
    expect(loop.body).toEqual({ error: "That would create a circular dependency: Postgres → Checkout API → Auth Service → Postgres", cycle: ["Postgres", "Checkout API", "Auth Service", "Postgres"] });
    await link(auth, checkout, 409);
    await api().put(deps(db)).set(await t.as("alex")).send({ dependsOn: [checkout] }).expect(409);
    // A diamond isn't a cycle.
    await link(checkout, db, 201);
    expect((await t.deps.pool.query(`SELECT count(*)::int AS n FROM service_dependencies`)).rows[0].n).toBe(3);
  });

  it("serializes concurrent changes: two halves of a cycle, or ten copies of one edge, can't both land", async () => {
    const { checkout, auth } = t.fx.services;
    const alex = await t.as("alex");
    const both = await Promise.all([
      api().post(deps(checkout)).set(alex).send({ dependsOnServiceId: auth }),
      api().post(deps(auth)).set(alex).send({ dependsOnServiceId: checkout }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);

    const db = await service("Postgres");
    const copies = await Promise.all(Array.from({ length: 10 }, () => api().post(deps(checkout)).set(alex).send({ dependsOnServiceId: db })));
    expect(copies.filter((r) => r.status === 201)).toHaveLength(1);
    expect(copies.filter((r) => r.status === 409)).toHaveLength(9);

    // Adds and removes racing each other leave a consistent graph.
    const cache = await service("Cache");
    const added = await link(checkout, cache, 201);
    await Promise.all([
      api().delete(`${deps(checkout)}/${added.body.dependency.dependencyId}`).set(alex),
      api().post(deps(auth)).set(alex).send({ dependsOnServiceId: cache }),
      api().patch(`${deps(checkout)}/${added.body.dependency.dependencyId}`).set(alex).send({ criticality: "soft" }),
    ]);
    const { rows } = await t.deps.pool.query(`SELECT service_id, depends_on_service_id FROM service_dependencies ORDER BY id`);
    expect(rows.filter((r) => r.depends_on_service_id === cache)).toEqual([{ service_id: auth, depends_on_service_id: cache }]);
  });
});

describe("the map", () => {
  it("shows the organization's services and dependencies, and flags dependents of an unhealthy service as possibly affected", async () => {
    const { checkout, auth } = t.fx.services;
    const db = await service("Postgres");
    const web = await service("Storefront");
    await link(web, checkout, 201);
    await link(checkout, db, 201, { kind: "database" });
    await link(auth, db, 201, { kind: "database", criticality: "soft" });

    const before = await api().get("/api/v1/service-map").set(await t.as("sam")).expect(200);
    expect(before.body.nodes.map((n: { slug: string }) => n.slug).sort()).toEqual(["auth-service", "checkout-api", "postgres", "storefront"]);
    expect(before.body.edges).toHaveLength(3);
    expect(before.body.atRisk).toEqual([]);

    await declare("sev1", db);
    const after = await api().get("/api/v1/service-map").set(await t.as("sam")).expect(200);
    const dbNode = after.body.nodes.find((n: { id: number }) => n.id === db);
    expect(dbNode).toMatchObject({ status: "outage", openIncidents: 1, worstSeverity: "sev1" });
    const risk = Object.fromEntries(after.body.atRisk.map((r: { id: number }) => [r.id, r]));
    expect(Object.keys(risk).map(Number).sort()).toEqual([checkout, auth, web].sort());
    expect(risk[web]).toMatchObject({ source: db, depth: 2, hard: true, path: [web, checkout, db] });
    expect(risk[auth]).toMatchObject({ hard: false });
    expect(after.body.note).toMatch(/Possible impact.*doesn't mean they are failing/);
    // The at-risk services' own status is untouched: impact is shown, not declared.
    expect(after.body.nodes.find((n: { id: number }) => n.id === web).status).toBe("operational");

    // Another organization sees only its own map.
    const eve = await api().get("/api/v1/service-map").set(await t.as("eve")).expect(200);
    expect(eve.body.nodes.map((n: { slug: string }) => n.slug)).toEqual(["other-api"]);
    expect(eve.body.edges).toEqual([]);
  });

  it("has a page per service with its open incidents", async () => {
    const number = await declare("sev2", t.fx.services.checkout);
    const { body } = await api().get(`/api/v1/services/${t.fx.services.checkout}`).set(await t.as("sam")).expect(200);
    expect(body.service).toMatchObject({ slug: "checkout-api", status: "degraded", open_incidents: [expect.objectContaining({ number, severity: "sev2" })] });
    await api().get(`/api/v1/services/999999`).set(await t.as("sam")).expect(404);
  });
});

describe("blast radius", () => {
  it("lists directly affected, dependent and potentially affected services, and possible upstream causes", async () => {
    const { checkout, auth } = t.fx.services;
    const db = await service("Postgres");
    const web = await service("Storefront");
    const cache = await service("Cache");
    await link(web, checkout, 201);
    await link(checkout, auth, 201);
    await link(checkout, cache, 201, { kind: "cache", criticality: "soft" });
    await link(auth, db, 201, { kind: "database" });

    const sam = await t.as("sam");
    const onDb = await declare("sev1", db);
    const r = await api().get(`/api/v1/incidents/${onDb}/blast-radius`).set(sam).expect(200);
    expect(r.body.directlyAffected.map((n: { id: number }) => n.id)).toEqual([db]);
    expect(r.body.dependents.map((n: { id: number }) => n.id)).toEqual([auth]);
    expect(r.body.potentiallyAffected.map((n: { id: number; depth: number }) => [n.id, n.depth])).toEqual([[checkout, 2], [web, 3]]);
    expect(r.body.potentiallyAffected[1].path.map((p: { name: string }) => p.name)).toEqual(["Postgres", "Auth Service", "Checkout API", "Storefront"]);
    expect(r.body.upstream).toEqual([]);
    expect(r.body.incident).toMatchObject({ number: onDb, severity: "sev1", active: true });
    expect(r.body.note).toMatch(/Possible impact/);

    const onCheckout = await declare("sev2", checkout);
    const c = await api().get(`/api/v1/incidents/${onCheckout}/blast-radius`).set(sam).expect(200);
    expect(c.body.dependents.map((n: { id: number }) => n.id)).toEqual([web]);
    expect(c.body.upstream.map((n: { id: number; depth: number; hard: boolean }) => [n.id, n.depth, n.hard])).toEqual([[auth, 1, true], [cache, 1, false], [db, 2, true]]);
    // The upstream database has its own open SEV1: the card can point at it.
    expect(c.body.upstream.find((n: { id: number }) => n.id === db)).toMatchObject({ status: "outage", openIncidents: 1 });

    // Another organization can't see it.
    await api().get(`/api/v1/incidents/${onCheckout}/blast-radius`).set(await t.as("eve")).expect(404);
    await api().get(`/api/v1/incidents/0/blast-radius`).set(sam).expect(404);
  });

  it("copes with deleted services: their edges go, and an incident whose service is gone has an empty radius", async () => {
    const { checkout, auth } = t.fx.services;
    const db = await service("Postgres");
    await link(checkout, db, 201);
    await link(auth, db, 201);
    const number = await declare("sev1", db);

    await t.deps.pool.query(`DELETE FROM services WHERE id = $1`, [db]);
    expect((await t.deps.pool.query(`SELECT count(*)::int AS n FROM service_dependencies`)).rows[0].n).toBe(0);
    const map = await api().get("/api/v1/service-map").set(await t.as("sam")).expect(200);
    expect(map.body.edges).toEqual([]);
    expect(map.body.atRisk).toEqual([]);
    const r = await api().get(`/api/v1/incidents/${number}/blast-radius`).set(await t.as("sam")).expect(200);
    expect(r.body).toMatchObject({ directlyAffected: [], dependents: [], potentiallyAffected: [], upstream: [] });
    await api().get(deps(db)).set(await t.as("sam")).expect(404);
    await link(checkout, db, 404);
  });
});

describe("large graphs", () => {
  it("serves a 400-service, 1,200-dependency map and still refuses a cycle that runs through all of it", async () => {
    const acme = t.fx.orgs.acme;
    const { rows } = await t.deps.pool.query<{ id: number }>(
      `INSERT INTO services (organization_id, name, slug)
       SELECT $1, 'Service ' || g, 'service-' || g FROM generate_series(1, 400) g RETURNING id`,
      [acme]
    );
    const ids = rows.map((r) => r.id);
    // A chain through every service, plus random forward edges (still acyclic).
    const pairs = new Set<string>();
    for (let i = 0; i < ids.length - 1; i++) pairs.add(`${ids[i]},${ids[i + 1]}`);
    let seed = 7;
    while (pairs.size < 1200) {
      seed = (seed * 48271) % 2147483647;
      const a = seed % (ids.length - 1);
      const b = a + 1 + ((seed >> 8) % Math.min(40, ids.length - a - 1));
      pairs.add(`${ids[a]},${ids[b]}`);
    }
    const [from, to] = [[...pairs].map((p) => Number(p.split(",")[0])), [...pairs].map((p) => Number(p.split(",")[1]))];
    await t.deps.pool.query(
      `INSERT INTO service_dependencies (organization_id, service_id, depends_on_service_id) SELECT $1, unnest($2::int[]), unnest($3::int[])`,
      [acme, from, to]
    );

    const sam = await t.as("sam");
    const started = Date.now();
    const map = await api().get("/api/v1/service-map").set(sam).expect(200);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(map.body.nodes.length).toBe(402);
    expect(map.body.edges.length).toBe(1200);

    // The last service in the chain depending on the first would close a 400-long loop.
    const loop = await link(ids.at(-1)!, ids[0]!, 409);
    expect(loop.body.cycle.length).toBeGreaterThan(2);
    expect(loop.body.cycle[0]).toBe("Service 400");

    // An outage at the bottom of the chain: impact is bounded by the depth limit.
    const number = await declare("sev1", ids.at(-1)!);
    const r = await api().get(`/api/v1/incidents/${number}/blast-radius`).set(sam).expect(200);
    expect(r.body.dependents.length).toBeGreaterThan(0);
    expect(Math.max(...r.body.potentiallyAffected.map((n: { depth: number }) => n.depth))).toBeLessThanOrEqual(r.body.maxDepth);
  });
});
