import { describe, expect, it } from "vitest";
import {
  analyzeEvidence,
  blastRadius,
  createDependencySchema,
  cycleIfAdded,
  describeDependencyPaths,
  layoutGraph,
  propagateHealth,
  updateDependencySchema,
  walk,
  type DependencyCriticality,
  type EvidenceBundle,
  type GraphEdge,
  type GraphNode,
  type ServiceStatus,
} from "../src";

let nextEdge = 1;
const edge = (from: number, to: number, criticality: DependencyCriticality = "hard"): GraphEdge => ({
  id: nextEdge++,
  from,
  to,
  kind: "api",
  criticality,
  description: "",
});
const node = (id: number, status: ServiceStatus = "operational"): GraphNode => ({
  id,
  name: `svc-${id}`,
  slug: `svc-${id}`,
  status,
  teamName: null,
  openIncidents: 0,
  worstSeverity: null,
});

// web(1) → checkout(2) → db(3); web → auth(4) → db; checkout → cache(5) soft; iot(6) → db
const SHOP = [edge(1, 2), edge(2, 3), edge(1, 4), edge(4, 3), edge(2, 5, "soft"), edge(6, 3)];

describe("walking the dependency map", () => {
  it("goes upstream (causes) and downstream (impact) by shortest path, nearest first", () => {
    expect(walk(SHOP, 1, "upstream").map((r) => [r.id, r.depth])).toEqual([[2, 1], [4, 1], [3, 2], [5, 2]]);
    expect(walk(SHOP, 3, "downstream").map((r) => [r.id, r.depth])).toEqual([[2, 1], [4, 1], [6, 1], [1, 2]]);
    expect(walk(SHOP, 3, "downstream").find((r) => r.id === 1)!.path).toEqual([3, 2, 1]);
  });

  it("marks a path soft if any link on it is soft, and prefers an all-hard path of the same length", () => {
    expect(walk(SHOP, 1, "upstream").find((r) => r.id === 5)).toMatchObject({ hard: false, path: [1, 2, 5] });
    // 10 → 11 (soft) → 13 and 10 → 12 (hard) → 13: the hard route wins.
    const edges = [edge(10, 11, "soft"), edge(11, 13), edge(10, 12), edge(12, 13)];
    expect(walk(edges, 10, "upstream").find((r) => r.id === 13)).toMatchObject({ hard: true, path: [10, 12, 13] });
  });

  it("stops at the depth limit and never returns the start", () => {
    const chain = Array.from({ length: 20 }, (_, i) => edge(i + 1, i + 2));
    expect(walk(chain, 1, "upstream", 6).map((r) => r.id)).toEqual([2, 3, 4, 5, 6, 7]);
    expect(walk(chain, 1, "upstream", 6).some((r) => r.id === 1)).toBe(false);
  });

  it("terminates on cycles (rows written before the cycle rule)", () => {
    const loop = [edge(1, 2), edge(2, 3), edge(3, 1), edge(3, 4)];
    expect(walk(loop, 1, "upstream", 50).map((r) => r.id)).toEqual([2, 3, 4]);
    expect(walk(loop, 1, "downstream", 50).map((r) => r.id)).toEqual([3, 2]);
  });
});

describe("refusing cycles", () => {
  it("finds the loop a new edge would close and spells it out", () => {
    expect(cycleIfAdded(SHOP, 3, 1)).toEqual([3, 1, 2, 3]); // db → web → checkout → db
    expect(cycleIfAdded(SHOP, 2, 1)).toEqual([2, 1, 2]); // the direct back edge
    expect(cycleIfAdded(SHOP, 5, 5)).toEqual([5, 5]);
  });

  it("allows edges that keep the graph acyclic, including diamonds", () => {
    expect(cycleIfAdded(SHOP, 6, 4)).toBeNull();
    expect(cycleIfAdded(SHOP, 1, 3)).toBeNull(); // a shortcut alongside web → checkout → db
    expect(cycleIfAdded([], 1, 2)).toBeNull();
  });
});

describe("health propagation", () => {
  it("flags services depending on an unhealthy one as possibly affected, not the healthy upstream", () => {
    const graph = { nodes: [1, 2, 4, 5, 6].map((id) => node(id)).concat(node(3, "outage")), edges: SHOP };
    const risk = propagateHealth(graph);
    expect([...risk.keys()].sort()).toEqual([1, 2, 4, 6]);
    expect(risk.get(1)).toMatchObject({ source: 3, depth: 2, hard: true });
    expect(risk.get(1)!.path).toEqual([1, 2, 3]); // the at-risk service first
    expect(risk.has(5)).toBe(false); // the cache is a dependency of checkout, not a dependent of the db
  });

  it("treats maintenance as planned, and an unhealthy service is never 'at risk' itself", () => {
    const graph = { nodes: [node(1), node(2, "degraded"), node(3, "maintenance"), node(4), node(5), node(6)], edges: SHOP };
    const risk = propagateHealth(graph);
    expect([...risk.keys()]).toEqual([1]); // only the web depends on checkout
    expect(risk.has(2)).toBe(false);
  });

  it("reports the nearest unhealthy source when there are several", () => {
    const graph = { nodes: [node(1), node(2, "degraded"), node(3, "outage"), node(4), node(5), node(6)], edges: SHOP };
    expect(propagateHealth(graph).get(1)).toMatchObject({ source: 2, depth: 1 });
  });
});

describe("blast radius", () => {
  it("splits direct dependents from services affected through others, and lists possible upstream causes", () => {
    const r = blastRadius(SHOP, [2]); // checkout is failing
    expect(r.directlyAffected).toEqual([2]);
    expect(r.dependents.map((e) => e.id)).toEqual([1]);
    expect(r.potentiallyAffected).toEqual([]);
    expect(r.upstream.map((e) => e.id)).toEqual([3, 5]);

    const db = blastRadius(SHOP, [3]);
    expect(db.dependents.map((e) => e.id)).toEqual([2, 4, 6]);
    expect(db.potentiallyAffected.map((e) => [e.id, e.path])).toEqual([[1, [3, 2, 1]]]);
    expect(db.upstream).toEqual([]);
  });

  it("handles several affected services and none", () => {
    const r = blastRadius(SHOP, [2, 4]);
    expect(r.dependents.map((e) => e.id)).toEqual([1]);
    expect(r.upstream.map((e) => e.id)).toEqual([3, 5]);
    expect(blastRadius(SHOP, [])).toEqual({ directlyAffected: [], dependents: [], potentiallyAffected: [], upstream: [] });
  });
});

describe("layout", () => {
  it("puts services without dependencies on the right and their callers to the left", () => {
    const nodes = [1, 2, 3, 4, 5, 6].map((id) => node(id));
    const pos = layoutGraph(nodes, SHOP);
    const col = (id: number) => pos.get(id)!.column;
    expect(col(1)).toBe(0); // web
    expect(col(2)).toBe(1);
    expect(col(4)).toBe(1);
    expect(col(3)).toBe(2); // db
    expect(col(5)).toBe(2); // cache
    expect(col(6)).toBe(1); // iot sits next to what it depends on
    // No two nodes share a position.
    expect(new Set([...pos.values()].map((p) => `${p.x},${p.y}`)).size).toBe(6);
  });

  it("places every node of a cyclic graph, and ignores edges to unknown nodes", () => {
    const nodes = [1, 2, 3, 4].map((id) => node(id));
    const pos = layoutGraph(nodes, [edge(1, 2), edge(2, 3), edge(3, 2), edge(3, 4), edge(4, 99)]);
    expect(pos.size).toBe(4);
    expect(new Set([...pos.values()].map((p) => `${p.x},${p.y}`)).size).toBe(4);
  });
});

describe("large graphs", () => {
  it("walks and lays out a 10,000-service chain without recursion limits", () => {
    const n = 10_000;
    const chain = Array.from({ length: n - 1 }, (_, i) => edge(i + 1, i + 2));
    expect(walk(chain, 1, "upstream", n).length).toBe(n - 1);
    expect(cycleIfAdded(chain, n, 1)).toHaveLength(n + 1);
    const pos = layoutGraph(Array.from({ length: n }, (_, i) => node(i + 1)), chain);
    expect(pos.get(1)!.column).toBe(0);
    expect(pos.get(n)!.column).toBe(n - 1);
  });

  it("handles 2,000 services and 6,000 dependencies quickly", () => {
    // A random DAG: edges only from lower to higher ids.
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const n = 2000;
    const pairs = new Set<string>();
    const edges: GraphEdge[] = [];
    while (edges.length < 6000) {
      const a = 1 + Math.floor(rand() * (n - 1));
      const b = a + 1 + Math.floor(rand() * Math.min(50, n - a));
      if (b > n || pairs.has(`${a}-${b}`)) continue;
      pairs.add(`${a}-${b}`);
      edges.push(edge(a, b, rand() < 0.2 ? "soft" : "hard"));
    }
    const nodes = Array.from({ length: n }, (_, i) => node(i + 1, i % 97 === 0 ? "outage" : "operational"));
    const started = performance.now();
    const risk = propagateHealth({ nodes, edges });
    const radius = blastRadius(edges, [n]);
    const pos = layoutGraph(nodes, edges);
    for (let i = 0; i < 100; i++) cycleIfAdded(edges, 1 + Math.floor(rand() * n), 1 + Math.floor(rand() * n));
    expect(performance.now() - started).toBeLessThan(5000);
    expect(pos.size).toBe(n);
    expect(risk.size).toBeGreaterThan(0);
    expect(radius.upstream).toEqual([]); // the last id depends on nothing
    // Every at-risk path really leads to an unhealthy service.
    for (const r of risk.values()) expect(nodes[r.path.at(-1)! - 1]!.status).toBe("outage");
  });
});

describe("validation", () => {
  it("defaults kind and criticality and rejects unknown values", () => {
    expect(createDependencySchema.parse({ dependsOnServiceId: 4 })).toEqual({ dependsOnServiceId: 4, kind: "api", criticality: "hard", description: "" });
    expect(createDependencySchema.safeParse({ dependsOnServiceId: 4, kind: "telepathy" }).success).toBe(false);
    expect(createDependencySchema.safeParse({ dependsOnServiceId: -1 }).success).toBe(false);
    expect(createDependencySchema.safeParse({ dependsOnServiceId: 4, organizationId: 2 }).success).toBe(false); // strict
    expect(updateDependencySchema.safeParse({}).success).toBe(false);
    expect(updateDependencySchema.parse({ criticality: "soft" })).toEqual({ criticality: "soft" });
  });
});

describe("the investigator and the map", () => {
  const bundle = (paths: NonNullable<EvidenceBundle["dependencies"]["paths"]>): EvidenceBundle => ({
    incident: {
      number: 9,
      title: "Checkout failing",
      severity: "sev1",
      status: "triggered",
      service: "checkout-api",
      serviceName: "Checkout API",
      triggeredAt: "2026-12-12T10:05:00.000Z",
      firstAlertAt: "2026-12-12T10:05:00.000Z",
      acknowledgedAt: null,
      resolvedAt: null,
    },
    window: { from: "2026-12-12T08:05:00.000Z", to: "2026-12-12T10:35:00.000Z" },
    dependencies: {
      upstream: paths.filter((p) => p.direction === "upstream").map((p) => p.service),
      downstream: paths.filter((p) => p.direction === "downstream").map((p) => p.service),
      paths,
    },
    alerts: [
      { id: "alert:a1", service: "postgres-primary", title: "Too many connections", severity: "critical", count: 3, at: "2026-12-12T10:01:00.000Z", lastAt: "2026-12-12T10:04:00.000Z", incident: null },
      { id: "alert:a2", service: "checkout-api", title: "Error rate", severity: "critical", count: 1, at: "2026-12-12T10:05:00.000Z", lastAt: "2026-12-12T10:05:00.000Z", incident: 9 },
    ],
    deployments: [],
    logGroups: [],
    relatedIncidents: [],
    timeline: [],
  });
  const pg = (hard: boolean, depth: number) => ({
    service: "postgres-primary",
    name: "PostgreSQL",
    direction: "upstream" as const,
    depth,
    via: depth === 1 ? ["checkout-api", "postgres-primary"] : ["checkout-api", "auth-service", "postgres-primary"],
    kind: "database",
    hard,
    status: "outage",
    openIncidents: 1,
  });

  it("explains indirect dependencies by their path and trusts soft ones less", () => {
    const direct = analyzeEvidence(bundle([pg(true, 1)])).hypotheses.find((h) => h.category === "dependency")!;
    const indirect = analyzeEvidence(bundle([pg(true, 2)])).hypotheses.find((h) => h.category === "dependency")!;
    const soft = analyzeEvidence(bundle([pg(false, 1)])).hypotheses.find((h) => h.category === "dependency")!;
    expect(direct.reasoning).toMatch(/postgres-primary is a dependency of Checkout API/);
    expect(indirect.reasoning).toMatch(/depends on postgres-primary indirectly \(checkout-api → auth-service → postgres-primary\)/);
    expect(soft.reasoning).toMatch(/soft/);
    expect(direct.score!).toBeGreaterThan(indirect.score!);
    expect(indirect.score!).toBeGreaterThan(soft.score!);
  });

  it("names downstream services as possible impact, not as failures", () => {
    const f = analyzeEvidence(bundle([pg(true, 1), { ...pg(true, 1), service: "storefront-web", name: "Storefront", direction: "downstream", via: ["checkout-api", "storefront-web"], status: "operational", openIncidents: 0 }]));
    expect(f.openQuestions.join("\n")).toMatch(/depend on checkout-api \(storefront-web\) affected\? .*possible impact, not confirmed failures/);
    expect(describeDependencyPaths(bundle([pg(false, 2)]).dependencies)).toEqual([
      "dependency map (upstream = possible causes, downstream = possible impact):",
      "- upstream postgres-primary (PostgreSQL): via checkout-api → auth-service → postgres-primary, database, soft, status outage, 1 open incident",
    ]);
  });
});
