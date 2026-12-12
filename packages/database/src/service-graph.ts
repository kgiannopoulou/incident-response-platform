import type pg from "pg";
import type { ServiceGraph } from "@irp/shared";

type Db = Pick<pg.PoolClient, "query">;

// One organization's dependency map: every service with its health and
// open incidents, and every dependency between them. Read by the API (the
// map, blast radius) and the worker (the investigator's dependency tool).
// Both queries are scoped to the organization; the composite foreign keys
// on service_dependencies guarantee both ends of an edge are in it.
export async function loadServiceGraph(db: Db, organizationId: number): Promise<ServiceGraph> {
  const nodes = await db.query(
      `SELECT s.id, s.name, s.slug, s.status, t.name AS "teamName",
              count(i.id)::int AS "openIncidents",
              (array_agg(i.severity ORDER BY i.severity) FILTER (WHERE i.id IS NOT NULL))[1] AS "worstSeverity"
       FROM services s
       LEFT JOIN teams t ON t.id = s.team_id
       LEFT JOIN incidents i ON i.service_id = s.id AND i.status <> 'resolved'
       WHERE s.organization_id = $1
       GROUP BY s.id, t.name
       ORDER BY s.name`,
    [organizationId]
  );
  const edges = await db.query(
      `SELECT id::int, service_id AS "from", depends_on_service_id AS "to", kind, criticality, description
       FROM service_dependencies WHERE organization_id = $1 ORDER BY id`,
    [organizationId]
  );
  return { nodes: nodes.rows, edges: edges.rows };
}
