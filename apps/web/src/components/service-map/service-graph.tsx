"use client";

import "@xyflow/react/dist/style.css";
import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import { useMemo } from "react";
import { layoutGraph, type AtRisk, type GraphEdge, type GraphNode, type ServiceStatus } from "@irp/shared";
import { cx } from "@/components/ui";

// The dependency map, drawn with React Flow. An arrow A → B means "A depends
// on B", so callers sit on the left and databases / third parties on the
// right. Node colour is the service's own health. Two optional overlays:
//
//   atRisk  services that depend on an unhealthy service: an amber dashed
//           outline and "possible impact" (never shown as an outage)
//   roles   an incident's blast radius: affected / depends on it /
//           potentially affected / possible cause; everything else dims

export type BlastRole = "affected" | "dependent" | "potential" | "upstream";

export const HEALTH: Record<ServiceStatus, { label: string; border: string; dot: string; hex: string }> = {
  operational: { label: "Operational", border: "border-emerald-600/70", dot: "bg-emerald-500", hex: "#10b981" },
  degraded: { label: "Degraded", border: "border-amber-400", dot: "bg-amber-400", hex: "#fbbf24" },
  outage: { label: "Outage", border: "border-red-500", dot: "bg-red-500", hex: "#ef4444" },
  maintenance: { label: "Maintenance", border: "border-sky-400", dot: "bg-sky-400", hex: "#38bdf8" },
};

export const ROLE: Record<BlastRole, { label: string; className: string }> = {
  affected: { label: "Affected", className: "bg-red-500/20 text-red-200" },
  dependent: { label: "Depends on it", className: "bg-amber-500/20 text-amber-200" },
  potential: { label: "Potentially affected", className: "bg-amber-500/10 text-amber-300" },
  upstream: { label: "Possible cause", className: "bg-sky-500/15 text-sky-200" },
};

type Data = { node: GraphNode; risk?: AtRisk; riskSource?: string; role?: BlastRole; dim: boolean; selected: boolean };

function ServiceNode({ data }: NodeProps<Node<Data>>) {
  const { node, risk, role, dim, selected } = data;
  const health = HEALTH[node.status];
  return (
    <div
      className={cx(
        "w-[200px] rounded-md border-2 bg-zinc-900 px-3 py-2 text-left shadow transition-opacity",
        health.border,
        risk && "outline-2 outline-offset-4 outline-dashed outline-amber-400/80",
        selected && "ring-2 ring-zinc-100 ring-offset-2 ring-offset-zinc-950",
        dim && "opacity-35"
      )}
      title={risk ? `Possible impact: depends on ${data.riskSource}, which is unhealthy` : undefined}
    >
      <Handle type="target" position={Position.Left} className="!h-1.5 !w-1.5 !border-0 !bg-zinc-600" />
      <div className="flex items-center gap-2">
        <span className={cx("h-2.5 w-2.5 shrink-0 rounded-full", health.dot, node.status === "outage" && "animate-pulse")} />
        <span className="truncate text-sm font-medium text-zinc-100">{node.name}</span>
      </div>
      <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-zinc-400">
        <span>{health.label}</span>
        {node.openIncidents > 0 && (
          <span className="rounded bg-red-500/15 px-1 text-red-300">
            {node.openIncidents} open{node.worstSeverity ? ` · ${node.worstSeverity.toUpperCase()}` : ""}
          </span>
        )}
      </div>
      {(role || risk) && (
        <div className="mt-1 flex flex-wrap gap-1">
          {role && <span className={cx("rounded px-1.5 py-px text-[10px] font-medium", ROLE[role].className)}>{ROLE[role].label}</span>}
          {risk && !role && <span className="rounded bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-200">Possible impact</span>}
        </div>
      )}
      <Handle type="source" position={Position.Right} className="!h-1.5 !w-1.5 !border-0 !bg-zinc-600" />
    </div>
  );
}

const nodeTypes = { service: ServiceNode };

export function ServiceGraph({
  nodes,
  edges,
  atRisk,
  roles,
  selectedId,
  onSelect,
  height,
}: {
  nodes: GraphNode[];
  edges: GraphEdge[];
  atRisk?: Map<number, AtRisk>;
  roles?: Map<number, BlastRole>;
  selectedId?: number | null;
  onSelect?: (id: number) => void;
  height?: number; // default: fits the tallest column, 320-620 px
}) {
  const positions = useMemo(() => layoutGraph(nodes, edges, { columnWidth: 290, rowHeight: 104 }), [nodes, edges]);

  const flowNodes = useMemo<Node<Data>[]>(() => {
    const nameOf = new Map(nodes.map((n) => [n.id, n.name]));
    return nodes.map((node) => {
      const risk = atRisk?.get(node.id);
      const role = roles?.get(node.id);
      const p = positions.get(node.id) ?? { x: 0, y: 0 };
      return {
        id: String(node.id),
        type: "service",
        position: { x: p.x, y: p.y },
        data: {
          node,
          risk,
          riskSource: risk ? nameOf.get(risk.source) : undefined,
          role,
          dim: Boolean(roles && roles.size > 0 && !role),
          selected: selectedId === node.id,
        },
      };
    });
  }, [nodes, positions, atRisk, roles, selectedId]);

  const flowEdges = useMemo<Edge[]>(() => {
    // Edges on an at-risk path (towards the unhealthy service) are amber.
    const riskEdges = new Set<string>();
    for (const r of atRisk?.values() ?? []) for (let i = 0; i < r.path.length - 1; i++) riskEdges.add(`${r.path[i]}-${r.path[i + 1]}`);
    const showLabels = edges.length <= 30;
    return edges.map((e) => {
      const inRadius = roles && roles.size > 0 ? roles.has(e.from) && roles.has(e.to) : true;
      const risky = riskEdges.has(`${e.from}-${e.to}`);
      const color = !inRadius ? "#3f3f46" : risky ? "#f59e0b" : "#71717a";
      return {
        id: String(e.id),
        source: String(e.from),
        target: String(e.to),
        animated: risky,
        label: showLabels ? `${e.kind.replace("_", " ")}${e.criticality === "soft" ? " · soft" : ""}` : undefined,
        labelStyle: { fill: "#a1a1aa", fontSize: 10 },
        labelBgStyle: { fill: "#18181b" },
        style: { stroke: color, strokeWidth: risky ? 2 : 1.25, strokeDasharray: e.criticality === "soft" ? "5 4" : undefined, opacity: inRadius ? 1 : 0.4 },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 16, height: 16 },
      };
    });
  }, [edges, atRisk, roles]);

  const tallest = Math.max(1, ...Array.from(positions.values()).reduce((m, p) => m.set(p.column, (m.get(p.column) ?? 0) + 1), new Map<number, number>()).values());
  const h = height ?? Math.min(620, Math.max(320, tallest * 110 + 90));
  return (
    <div style={{ height: h }} className="overflow-hidden rounded-md border border-zinc-800 bg-zinc-950">
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        forceColorMode="dark"
        fitView
        fitViewOptions={{ padding: 0.15, maxZoom: 1.1 }}
        minZoom={0.1}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesFocusable={false}
        onNodeClick={(_, n) => onSelect?.(Number(n.id))}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={24} color="#27272a" />
        <Controls showInteractive={false} />
        {nodes.length > 25 && <MiniMap pannable zoomable nodeColor={(n) => HEALTH[(n.data as Data).node.status].hex} maskColor="rgba(9,9,11,0.7)" />}
      </ReactFlow>
    </div>
  );
}

// The health and overlay legend shown next to a map.
export function GraphLegend({ blast }: { blast?: boolean }) {
  return (
    <div className="space-y-3 text-xs text-zinc-400">
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {(Object.keys(HEALTH) as ServiceStatus[]).map((s) => (
          <span key={s} className="inline-flex items-center gap-1.5">
            <span className={cx("h-2.5 w-2.5 rounded-full", HEALTH[s].dot)} />
            {HEALTH[s].label}
          </span>
        ))}
      </div>
      <p>
        <span className="font-medium text-zinc-300">A → B</span> means A depends on B. Solid lines are hard dependencies, dashed lines soft ones (A degrades or
        falls back without B).
      </p>
      {blast ? (
        <div className="flex flex-wrap gap-1.5">
          {(Object.keys(ROLE) as BlastRole[]).map((r) => (
            <span key={r} className={cx("rounded px-1.5 py-px text-[11px] font-medium", ROLE[r].className)}>
              {ROLE[r].label}
            </span>
          ))}
        </div>
      ) : (
        <p>
          <span className="rounded bg-amber-500/15 px-1.5 py-px font-medium text-amber-200">Possible impact</span> (amber dashed outline): the service depends on
          an unhealthy one. That&apos;s a risk to check, not a confirmed outage; its own colour still shows its own health.
        </p>
      )}
    </div>
  );
}
