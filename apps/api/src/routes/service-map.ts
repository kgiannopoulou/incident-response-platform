import { Router, type Request } from "express";
import type { PoolClient } from "pg";
import { loadServiceGraph } from "@irp/database";
import {
  blastRadius,
  createDependencySchema,
  cycleIfAdded,
  MAX_DEPENDENCIES_PER_SERVICE,
  MAX_IMPACT_DEPTH,
  propagateHealth,
  serviceDependenciesSchema,
  updateDependencySchema,
  type BlastRadiusEntry,
  type GraphNode,
  type ServiceGraph,
} from "@irp/shared";
import type { Deps } from "../deps";
import { audit } from "../lib/audit";
import { requireAdmin } from "../lib/auth";
import { runTx, type Effects } from "../lib/effects";
import { HttpError, notFound, parseId } from "../lib/http";

// The service dependency map (docs/service-map.md):
//
//   GET    /services/:id/dependencies                    what it depends on, what depends on it
//   POST   /services/:id/dependencies                    add one (admin)
//   PATCH  /services/:id/dependencies/:dependencyId      change kind / criticality / description (admin)
//   DELETE /services/:id/dependencies/:dependencyId      remove one (admin)
//   PUT    /services/:id/dependencies                    replace the list (admin; older API)
//   GET    /service-map                                  the whole graph with health and possible impact
//   GET    /incidents/:number/blast-radius               affected, dependent and potentially affected services
//
// Rules for a dependency: both services belong to the caller's organization
// (a foreign id is a 404, and composite foreign keys back that up), no
// self-dependencies, no duplicates, and no cycles. Every write takes a
// per-organization advisory lock first, so the cycle check sees every
// committed edge and two concurrent requests can't each add half of a loop.

type Db = Pick<PoolClient, "query">;

const IMPACT_NOTE =
  "Possible impact, worked out from the dependency map: these services rely on something that is affected. It doesn't mean they are failing; check their own alerts and health.";

async function lockDependencies(db: Db, organizationId: number) {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('service_dependencies'), $1)`, [organizationId]);
}

async function serviceInOrg(db: Db, id: number, organizationId: number) {
  const { rows } = await db.query<{ id: number; name: string; slug: string }>(
    `SELECT id, name, slug FROM services WHERE id = $1 AND organization_id = $2`,
    [id, organizationId]
  );
  if (!rows[0]) throw notFound("Service");
  return rows[0];
}

// Refuses an edge that would close a loop, naming the loop.
async function assertNoCycle(db: Db, organizationId: number, from: number, to: number) {
  const { rows } = await db.query<{ from: number; to: number }>(
    `SELECT service_id AS "from", depends_on_service_id AS "to" FROM service_dependencies WHERE organization_id = $1`,
    [organizationId]
  );
  const cycle = cycleIfAdded(rows, from, to);
  if (!cycle) return;
  const { rows: names } = await db.query<{ id: number; name: string }>(`SELECT id, name FROM services WHERE id = ANY($1)`, [cycle]);
  const nameOf = new Map(names.map((n) => [n.id, n.name]));
  const path = cycle.map((id) => nameOf.get(id) ?? String(id));
  throw new HttpError(409, `That would create a circular dependency: ${path.join(" → ")}`, { cycle: path });
}

function changed(fx: Effects, organizationId: number, ...serviceIds: number[]) {
  for (const serviceId of new Set(serviceIds)) fx.publish(organizationId, { type: "service.updated", serviceId });
}

const DEPENDENCY_COLUMNS = `d.id::int AS "dependencyId", s.id, s.name, s.slug, s.status, d.kind, d.criticality, d.description, d.created_at AS "createdAt"`;

async function listDependencies(db: Db, serviceId: number) {
  const { rows: dependsOn } = await db.query(
    `SELECT ${DEPENDENCY_COLUMNS} FROM service_dependencies d JOIN services s ON s.id = d.depends_on_service_id
     WHERE d.service_id = $1 ORDER BY s.name`,
    [serviceId]
  );
  const { rows: dependents } = await db.query(
    `SELECT ${DEPENDENCY_COLUMNS} FROM service_dependencies d JOIN services s ON s.id = d.service_id
     WHERE d.depends_on_service_id = $1 ORDER BY s.name`,
    [serviceId]
  );
  return { dependsOn, dependents };
}

export function serviceDependenciesRouter(deps: Deps) {
  const router = Router({ mergeParams: true });
  const serviceId = (req: Request) => parseId((req.params as Record<string, string>).id, "Service");

  router.get("/", async (req, res) => {
    const id = serviceId(req);
    await serviceInOrg(deps.pool, id, req.user!.organizationId);
    res.json(await listDependencies(deps.pool, id));
  });

  router.post("/", requireAdmin, async (req, res) => {
    const id = serviceId(req);
    const data = createDependencySchema.parse(req.body);
    const orgId = req.user!.organizationId;
    if (data.dependsOnServiceId === id) throw new HttpError(400, "A service can't depend on itself");
    const dependency = await runTx(deps, async (db, fx) => {
      await lockDependencies(db, orgId);
      const service = await serviceInOrg(db, id, orgId);
      const target = await serviceInOrg(db, data.dependsOnServiceId, orgId);
      const { rows: existing } = await db.query<{ id: number; count: number }>(
        `SELECT (SELECT id::int FROM service_dependencies WHERE service_id = $1 AND depends_on_service_id = $2) AS id,
                (SELECT count(*)::int FROM service_dependencies WHERE service_id = $1) AS count`,
        [id, target.id]
      );
      if (existing[0]!.id) throw new HttpError(409, `${service.name} already depends on ${target.name}`, { dependencyId: existing[0]!.id });
      if (existing[0]!.count >= MAX_DEPENDENCIES_PER_SERVICE) {
        throw new HttpError(400, `A service can have at most ${MAX_DEPENDENCIES_PER_SERVICE} dependencies`);
      }
      await assertNoCycle(db, orgId, id, target.id);
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO service_dependencies (organization_id, service_id, depends_on_service_id, kind, criticality, description, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id::int`,
        [orgId, id, target.id, data.kind, data.criticality, data.description, req.user!.id]
      );
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "service.dependency_added",
        entityType: "service",
        entityId: id,
        details: { dependencyId: rows[0]!.id, dependsOn: target.slug, kind: data.kind, criticality: data.criticality },
      });
      changed(fx, orgId, id, target.id);
      return { dependencyId: rows[0]!.id, id: target.id, name: target.name, slug: target.slug, kind: data.kind, criticality: data.criticality, description: data.description };
    });
    res.status(201).json({ dependency });
  });

  router.patch("/:dependencyId", requireAdmin, async (req, res) => {
    const id = serviceId(req);
    const dependencyId = parseId((req.params as Record<string, string>).dependencyId, "Dependency");
    const data = updateDependencySchema.parse(req.body);
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db, fx) => {
      await lockDependencies(db, orgId);
      const { rows } = await db.query<{ depends_on_service_id: number }>(
        `UPDATE service_dependencies SET kind = COALESCE($4, kind), criticality = COALESCE($5, criticality), description = COALESCE($6, description)
         WHERE id = $1 AND service_id = $2 AND organization_id = $3 RETURNING depends_on_service_id`,
        [dependencyId, id, orgId, data.kind ?? null, data.criticality ?? null, data.description ?? null]
      );
      if (!rows[0]) throw notFound("Dependency");
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "service.dependency_updated",
        entityType: "service",
        entityId: id,
        details: { dependencyId, ...data },
      });
      changed(fx, orgId, id, rows[0].depends_on_service_id);
    });
    res.json(await listDependencies(deps.pool, id));
  });

  router.delete("/:dependencyId", requireAdmin, async (req, res) => {
    const id = serviceId(req);
    const dependencyId = parseId((req.params as Record<string, string>).dependencyId, "Dependency");
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db, fx) => {
      await lockDependencies(db, orgId);
      const { rows } = await db.query<{ depends_on_service_id: number; slug: string }>(
        `DELETE FROM service_dependencies d USING services s
         WHERE d.id = $1 AND d.service_id = $2 AND d.organization_id = $3 AND s.id = d.depends_on_service_id
         RETURNING d.depends_on_service_id, s.slug`,
        [dependencyId, id, orgId]
      );
      if (!rows[0]) throw notFound("Dependency");
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "service.dependency_removed",
        entityType: "service",
        entityId: id,
        details: { dependencyId, dependsOn: rows[0].slug },
      });
      changed(fx, orgId, id, rows[0].depends_on_service_id);
    });
    res.status(204).end();
  });

  // Replaces the list of services this one depends on (new edges get the
  // default kind and criticality; edges that stay keep theirs).
  router.put("/", requireAdmin, async (req, res) => {
    const id = serviceId(req);
    const { dependsOn } = serviceDependenciesSchema.parse(req.body);
    const unique = [...new Set(dependsOn)];
    if (unique.includes(id)) throw new HttpError(400, "A service can't depend on itself");
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db, fx) => {
      await lockDependencies(db, orgId);
      await serviceInOrg(db, id, orgId);
      const { rows: found } = await db.query<{ id: number }>(`SELECT id FROM services WHERE id = ANY($1) AND organization_id = $2`, [unique, orgId]);
      if (found.length !== unique.length) throw notFound("Service");
      const { rows: removed } = await db.query<{ depends_on_service_id: number }>(
        `DELETE FROM service_dependencies WHERE service_id = $1 AND NOT (depends_on_service_id = ANY($2)) RETURNING depends_on_service_id`,
        [id, unique]
      );
      const { rows: kept } = await db.query<{ depends_on_service_id: number }>(
        `SELECT depends_on_service_id FROM service_dependencies WHERE service_id = $1`,
        [id]
      );
      const keptIds = new Set(kept.map((k) => k.depends_on_service_id));
      for (const target of unique.filter((t) => !keptIds.has(t))) {
        await assertNoCycle(db, orgId, id, target);
        await db.query(
          `INSERT INTO service_dependencies (organization_id, service_id, depends_on_service_id, created_by) VALUES ($1, $2, $3, $4)`,
          [orgId, id, target, req.user!.id]
        );
      }
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "service.dependencies",
        entityType: "service",
        entityId: id,
        details: { dependsOn: unique },
      });
      changed(fx, orgId, id, ...unique, ...removed.map((r) => r.depends_on_service_id));
    });
    res.json({ ok: true });
  });

  return router;
}

// ---------------------------------------------------------------------------
// The map and blast radius
// ---------------------------------------------------------------------------

function entries(graph: ServiceGraph, list: BlastRadiusEntry[]) {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  return list.map((r) => ({
    ...byId.get(r.id)!,
    depth: r.depth,
    hard: r.hard,
    kind: r.kind,
    path: r.path.map((id) => ({ id, name: byId.get(id)!.name })),
  }));
}

export function serviceMapRouter(deps: Deps) {
  const router = Router();

  router.get("/", async (req, res) => {
    const graph = await loadServiceGraph(deps.pool, req.user!.organizationId);
    res.json({
      ...graph,
      atRisk: [...propagateHealth(graph).values()],
      maxDepth: MAX_IMPACT_DEPTH,
      note: IMPACT_NOTE,
    });
  });

  return router;
}

export function blastRadiusRouter(deps: Deps) {
  const router = Router({ mergeParams: true });

  router.get("/", async (req, res) => {
    const orgId = req.user!.organizationId;
    const number = parseId((req.params as Record<string, string>).number, "Incident");
    const { rows } = await deps.pool.query<{ id: number; number: number; status: string; severity: string; service_id: number | null }>(
      `SELECT id, number, status, severity, service_id FROM incidents WHERE organization_id = $1 AND number = $2`,
      [orgId, number]
    );
    const incident = rows[0];
    if (!incident) throw notFound("Incident");
    // The incident's service, plus any other service whose alerts were
    // grouped into it.
    const { rows: alertServices } = await deps.pool.query<{ service_id: number }>(
      `SELECT DISTINCT a.service_id FROM incident_alerts ia JOIN alerts a ON a.id = ia.alert_id
       WHERE ia.incident_id = $1 AND a.organization_id = $2`,
      [incident.id, orgId]
    );
    const graph = await loadServiceGraph(deps.pool, orgId);
    const known = new Set(graph.nodes.map((n) => n.id));
    const affected = [...new Set([incident.service_id, ...alertServices.map((a) => a.service_id)])].filter(
      (id): id is number => id !== null && known.has(id)
    );
    const radius = blastRadius(graph.edges, affected);
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    res.json({
      incident: { number: incident.number, status: incident.status, severity: incident.severity, active: incident.status !== "resolved" },
      directlyAffected: radius.directlyAffected.map((id) => byId.get(id) as GraphNode),
      dependents: entries(graph, radius.dependents),
      potentiallyAffected: entries(graph, radius.potentiallyAffected),
      upstream: entries(graph, radius.upstream),
      maxDepth: MAX_IMPACT_DEPTH,
      note: IMPACT_NOTE,
    });
  });

  return router;
}
