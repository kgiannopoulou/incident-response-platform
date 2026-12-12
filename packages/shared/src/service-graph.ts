import { z } from "zod";
import type { IncidentSeverity, ServiceStatus } from "./domain";

// The service dependency map (docs/service-map.md).
//
// An edge `from → to` means "from depends on to": checkout-api → postgres.
//
//   upstream of X    what X depends on, transitively: possible causes when X fails
//   downstream of X  what depends on X, transitively: possible impact when X fails
//
// Everything here is pure and works on any graph, including ones with
// cycles (the API refuses new cycles, but rows written before that rule, or
// by hand, may contain them): traversals keep a visited set and are
// iterative, so a 10,000-node chain doesn't blow the stack.

export const DEPENDENCY_KINDS = ["api", "database", "cache", "queue", "storage", "auth", "third_party", "other"] as const;
export type DependencyKind = (typeof DEPENDENCY_KINDS)[number];
export const DEPENDENCY_KIND_LABELS: Record<DependencyKind, string> = {
  api: "API calls",
  database: "Database",
  cache: "Cache",
  queue: "Queue / events",
  storage: "Storage",
  auth: "Authentication",
  third_party: "Third party",
  other: "Other",
};

export const DEPENDENCY_CRITICALITIES = ["hard", "soft"] as const;
export type DependencyCriticality = (typeof DEPENDENCY_CRITICALITIES)[number];
export const DEPENDENCY_CRITICALITY_LABELS: Record<DependencyCriticality, string> = {
  hard: "Hard: can't work without it",
  soft: "Soft: degrades or falls back",
};

export const MAX_DEPENDENCIES_PER_SERVICE = 50;
// How far impact and causes are followed. Deep enough for real call chains;
// beyond it "potentially affected" stops meaning much.
export const MAX_IMPACT_DEPTH = 6;

export const createDependencySchema = z.strictObject({
  dependsOnServiceId: z.number().int().positive(),
  kind: z.enum(DEPENDENCY_KINDS).default("api"),
  criticality: z.enum(DEPENDENCY_CRITICALITIES).default("hard"),
  description: z.string().trim().max(200).default(""),
});
export type CreateDependencyInput = z.infer<typeof createDependencySchema>;

export const updateDependencySchema = z
  .strictObject({
    kind: z.enum(DEPENDENCY_KINDS).optional(),
    criticality: z.enum(DEPENDENCY_CRITICALITIES).optional(),
    description: z.string().trim().max(200).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "Nothing to change");

// ---------------------------------------------------------------------------
// Graph shapes (GET /service-map)
// ---------------------------------------------------------------------------

export type GraphNode = {
  id: number;
  name: string;
  slug: string;
  status: ServiceStatus;
  teamName: string | null;
  openIncidents: number;
  worstSeverity: IncidentSeverity | null;
};

export type GraphEdge = {
  id: number;
  from: number; // the dependent service
  to: number; // the service it depends on
  kind: DependencyKind;
  criticality: DependencyCriticality;
  description: string;
};

export type ServiceGraph = { nodes: GraphNode[]; edges: GraphEdge[] };

type Adjacency = Map<number, { id: number; edge: GraphEdge }[]>;

function adjacency(edges: GraphEdge[], direction: "upstream" | "downstream"): Adjacency {
  const adj: Adjacency = new Map();
  for (const e of edges) {
    const [a, b] = direction === "upstream" ? [e.from, e.to] : [e.to, e.from];
    let list = adj.get(a);
    if (!list) adj.set(a, (list = []));
    list.push({ id: b, edge: e });
  }
  return adj;
}

export type Reached = {
  id: number;
  depth: number; // 1 = a direct dependency / dependent
  path: number[]; // service ids from the start to this one, both included
  // Every edge on the path is hard. A soft link anywhere makes the
  // relationship weaker: a fallback may absorb the failure.
  hard: boolean;
  kind: DependencyKind; // of the last edge on the path
};

// Breadth-first from `start` (or several starts), so each service is reached
// by its shortest path; among equally short paths an all-hard one wins.
export function walk(
  edges: GraphEdge[],
  start: number | number[],
  direction: "upstream" | "downstream",
  maxDepth = MAX_IMPACT_DEPTH
): Reached[] {
  const adj = adjacency(edges, direction);
  const starts = Array.isArray(start) ? start : [start];
  const best = new Map<number, Reached>();
  const startSet = new Set(starts);
  let frontier: Reached[] = starts.map((id) => ({ id, depth: 0, path: [id], hard: true, kind: "other" as DependencyKind }));
  for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
    const next = new Map<number, Reached>();
    for (const r of frontier) {
      for (const { id, edge } of adj.get(r.id) ?? []) {
        if (startSet.has(id) || best.has(id)) continue;
        const candidate: Reached = { id, depth, path: [...r.path, id], hard: r.hard && edge.criticality === "hard", kind: edge.kind };
        const seen = next.get(id);
        if (!seen || (candidate.hard && !seen.hard)) next.set(id, candidate);
      }
    }
    for (const r of next.values()) best.set(r.id, r);
    frontier = [...next.values()];
  }
  return [...best.values()].sort((a, b) => a.depth - b.depth || a.id - b.id);
}

// Would adding `from → to` close a cycle? Only if `from` is already
// reachable upstream of `to`. Returns that cycle as ids (from, to, …, from),
// or null.
export function cycleIfAdded(edges: Pick<GraphEdge, "from" | "to">[], from: number, to: number): number[] | null {
  if (from === to) return [from, from];
  const adj = new Map<number, number[]>();
  for (const e of edges) {
    let list = adj.get(e.from);
    if (!list) adj.set(e.from, (list = []));
    list.push(e.to);
  }
  const parent = new Map<number, number>([[to, to]]);
  const queue = [to];
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]!;
    for (const next of adj.get(cur) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, cur);
      if (next === from) {
        // Back from `from` to `to` along the BFS parents.
        const back = [from];
        for (let p = cur; p !== to; p = parent.get(p)!) back.push(p);
        back.push(to);
        return [from, ...back.reverse()]; // from → to → … → from
      }
      queue.push(next);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Health propagation and blast radius
// ---------------------------------------------------------------------------

// A service counts as unhealthy when its status says so (outage / degraded,
// which the API derives from open incidents). Maintenance is planned, not a
// failure.
export function isUnhealthy(node: Pick<GraphNode, "status">) {
  return node.status === "outage" || node.status === "degraded";
}

export type AtRisk = {
  id: number;
  // The nearest unhealthy service this one depends on, and the path to it
  // (this service first).
  source: number;
  path: number[];
  depth: number;
  hard: boolean;
};

// Services that depend, directly or not, on an unhealthy service and aren't
// unhealthy themselves. This is a *possible* impact: nothing here says those
// services are failing, only that something they rely on is.
export function propagateHealth(graph: ServiceGraph, maxDepth = MAX_IMPACT_DEPTH): Map<number, AtRisk> {
  const unhealthy = graph.nodes.filter(isUnhealthy).map((n) => n.id);
  const unhealthySet = new Set(unhealthy);
  const result = new Map<number, AtRisk>();
  // One walk per source keeps each path honest about where it leads.
  for (const source of unhealthy) {
    for (const r of walk(graph.edges, source, "downstream", maxDepth)) {
      if (unhealthySet.has(r.id)) continue;
      const seen = result.get(r.id);
      if (!seen || r.depth < seen.depth || (r.depth === seen.depth && r.hard && !seen.hard)) {
        result.set(r.id, { id: r.id, source, path: [...r.path].reverse(), depth: r.depth, hard: r.hard });
      }
    }
  }
  return result;
}

export type BlastRadiusEntry = {
  id: number;
  depth: number;
  path: number[]; // from the affected service to this one
  hard: boolean;
  kind: DependencyKind;
};

export type BlastRadius = {
  directlyAffected: number[];
  // Depend on an affected service directly.
  dependents: BlastRadiusEntry[];
  // Depend on it through other services (2+ hops).
  potentiallyAffected: BlastRadiusEntry[];
  // What the affected services depend on: places to look for a cause.
  upstream: BlastRadiusEntry[];
};

export function blastRadius(edges: GraphEdge[], affected: number[], maxDepth = MAX_IMPACT_DEPTH): BlastRadius {
  if (!affected.length) return { directlyAffected: [], dependents: [], potentiallyAffected: [], upstream: [] };
  const down = walk(edges, affected, "downstream", maxDepth);
  return {
    directlyAffected: [...affected],
    dependents: down.filter((r) => r.depth === 1),
    potentiallyAffected: down.filter((r) => r.depth > 1),
    upstream: walk(edges, affected, "upstream", maxDepth),
  };
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

// Columns by how deep the dependency chain beneath a service is: services
// with no dependencies (databases, third parties) on the right, their
// callers to the left. Rows ordered by the average row of their neighbours,
// a cheap way to cut down on crossing edges. Cycle members end up in the
// same or neighbouring columns; nothing loops.
export function layoutGraph(
  nodes: Pick<GraphNode, "id" | "name">[],
  edges: Pick<GraphEdge, "from" | "to">[],
  { columnWidth = 260, rowHeight = 96 }: { columnWidth?: number; rowHeight?: number } = {}
): Map<number, { x: number; y: number; column: number }> {
  const ids = new Set(nodes.map((n) => n.id));
  const real = edges.filter((e) => ids.has(e.from) && ids.has(e.to) && e.from !== e.to);
  const deps = new Map<number, number[]>();
  const users = new Map<number, number[]>();
  for (const n of nodes) {
    deps.set(n.id, []);
    users.set(n.id, []);
  }
  for (const e of real) {
    deps.get(e.from)!.push(e.to);
    users.get(e.to)!.push(e.from);
  }

  // Rank = longest dependency chain below (Kahn's algorithm from the sinks).
  const rank = new Map<number, number>();
  const remaining = new Map<number, number>();
  for (const n of nodes) remaining.set(n.id, deps.get(n.id)!.length);
  const queue = nodes.filter((n) => remaining.get(n.id) === 0).map((n) => n.id);
  for (const id of queue) rank.set(id, 0);
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    for (const u of users.get(id)!) {
      rank.set(u, Math.max(rank.get(u) ?? 0, rank.get(id)! + 1));
      const left = remaining.get(u)! - 1;
      remaining.set(u, left);
      if (left === 0) queue.push(u);
    }
  }
  // Nodes on a cycle never reach zero: place them one column past the
  // deepest dependency that did get a rank.
  for (const n of nodes) {
    if (rank.has(n.id) && remaining.get(n.id) === 0) continue;
    const known = deps.get(n.id)!.map((d) => (remaining.get(d) === 0 ? rank.get(d)! : -1));
    rank.set(n.id, Math.max(0, ...known.map((k) => k + 1)));
  }

  const maxRank = Math.max(0, ...rank.values());
  const columns: number[][] = Array.from({ length: maxRank + 1 }, () => []);
  const byName = [...nodes].sort((a, b) => a.name.localeCompare(b.name));
  for (const n of byName) columns[maxRank - rank.get(n.id)!]!.push(n.id);

  const row = new Map<number, number>();
  columns.forEach((col) => col.forEach((id, i) => row.set(id, i)));
  // A few sweeps ordering each column by the average row of all its
  // neighbours (dependencies and dependents), a cheap way to cut crossings.
  const neighbours = new Map(nodes.map((n) => [n.id, [...deps.get(n.id)!, ...users.get(n.id)!]]));
  const reorder = (col: number[]) => {
    const weight = (id: number) => {
      const ns = neighbours.get(id)!;
      return ns.length ? ns.reduce((s, n) => s + row.get(n)!, 0) / ns.length : row.get(id)!;
    };
    const weights = new Map(col.map((id) => [id, weight(id)]));
    col.sort((a, b) => weights.get(a)! - weights.get(b)! || row.get(a)! - row.get(b)!);
    col.forEach((id, i) => row.set(id, i));
  };
  for (let sweep = 0; sweep < 4; sweep++) {
    if (sweep % 2 === 0) for (let c = columns.length - 2; c >= 0; c--) reorder(columns[c]!);
    else for (let c = 1; c < columns.length; c++) reorder(columns[c]!);
  }

  const tallest = Math.max(1, ...columns.map((c) => c.length));
  const positions = new Map<number, { x: number; y: number; column: number }>();
  columns.forEach((col, c) => {
    const offset = ((tallest - col.length) * rowHeight) / 2;
    col.forEach((id, i) => positions.set(id, { x: c * columnWidth, y: offset + i * rowHeight, column: c }));
  });
  return positions;
}

// "checkout-api → auth-service → postgres-primary"
export function describePath(path: number[], nameOf: (id: number) => string) {
  return path.map(nameOf).join(" → ");
}
