"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useMemo, useState } from "react";
import { DEPENDENCY_KIND_LABELS, describePath, type AtRisk } from "@irp/shared";
import { GraphLegend, ServiceGraph, type BlastRole } from "@/components/service-map/service-graph";
import { Card, Empty, ErrorState, Loading, ServiceStatusPill, SeverityBadge, StatusBadge } from "@/components/ui";
import { useApi } from "@/lib/use-api";
import type { BlastRadiusResponse, DependencyRow, ServiceDetail, ServiceMapResponse } from "@/lib/types";

export default function ServiceMapPage() {
  return (
    <Suspense fallback={<Loading />}>
      <ServiceMap />
    </Suspense>
  );
}

function ServiceMap() {
  const params = useSearchParams();
  const incident = params.get("incident");
  const refresh = (e: { type: string }) => e.type === "service.updated" || e.type.startsWith("incident.");
  const map = useApi<ServiceMapResponse>("/service-map", refresh);
  const radius = useApi<BlastRadiusResponse>(incident && /^\d+$/.test(incident) ? `/incidents/${incident}/blast-radius` : null, refresh);
  const [selected, setSelected] = useState<number | null>(null);
  const [showImpact, setShowImpact] = useState(true);

  const atRisk = useMemo(() => new Map((map.data?.atRisk ?? []).map((r) => [r.id, r])), [map.data]);
  const roles = useMemo(() => {
    const r = new Map<number, BlastRole>();
    if (!radius.data) return r;
    for (const n of radius.data.upstream) r.set(n.id, "upstream");
    for (const n of radius.data.potentiallyAffected) r.set(n.id, "potential");
    for (const n of radius.data.dependents) r.set(n.id, "dependent");
    for (const n of radius.data.directlyAffected) r.set(n.id, "affected");
    return r;
  }, [radius.data]);

  if (map.error) return <ErrorState message={map.error} onRetry={map.reload} />;
  if (!map.data) return <Loading />;
  const { nodes, edges } = map.data;
  const nameOf = (id: number) => nodes.find((n) => n.id === id)?.name ?? `#${id}`;
  const unhealthy = nodes.filter((n) => n.status === "outage" || n.status === "degraded");
  const blastMode = Boolean(incident && radius.data);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Service map</h1>
          <p className="text-sm text-zinc-400">
            {nodes.length} services, {edges.length} dependencies. Click a service for its details.
          </p>
        </div>
        {!blastMode && (
          <label className="flex items-center gap-2 text-sm text-zinc-300">
            <input type="checkbox" checked={showImpact} onChange={(e) => setShowImpact(e.target.checked)} />
            Show possible impact of unhealthy services
          </label>
        )}
      </div>

      {incident && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 px-4 py-2 text-sm">
          {radius.error ? (
            <span className="text-red-300">{radius.error}</span>
          ) : radius.data ? (
            <span className="text-amber-100">
              Blast radius of{" "}
              <Link href={`/incidents/${incident}`} className="font-medium underline">
                INC-{incident}
              </Link>
              : {radius.data.directlyAffected.length} affected, {radius.data.dependents.length} depending on it, {radius.data.potentiallyAffected.length} potentially
              affected, {radius.data.upstream.length} possible causes upstream.
            </span>
          ) : (
            <span className="text-zinc-400">Loading blast radius…</span>
          )}
          <Link href="/service-map" className="text-xs text-zinc-400 hover:text-zinc-100">
            Show the whole map
          </Link>
        </div>
      )}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Card>
          {nodes.length === 0 ? (
            <Empty>No services yet.</Empty>
          ) : (
            <>
              <ServiceGraph
                nodes={nodes}
                edges={edges}
                atRisk={showImpact && !blastMode ? atRisk : undefined}
                roles={blastMode ? roles : undefined}
                selectedId={selected}
                onSelect={setSelected}
              />
              {edges.length === 0 && (
                <p className="mt-3 text-sm text-zinc-400">
                  No dependencies recorded yet. Add them on a service&apos;s page (Services → a service → Dependencies).
                </p>
              )}
            </>
          )}
        </Card>

        <div className="space-y-5">
          {selected !== null ? (
            <SelectedService id={selected} risk={atRisk.get(selected)} nameOf={nameOf} onClose={() => setSelected(null)} />
          ) : (
            <Card title={blastMode ? "Blast radius" : "Health"}>
              {blastMode ? (
                <p className="text-sm text-zinc-400">{radius.data!.note}</p>
              ) : unhealthy.length === 0 ? (
                <p className="text-sm text-zinc-400">Every service is operational or in planned maintenance.</p>
              ) : (
                <div className="space-y-3 text-sm">
                  {unhealthy.map((n) => {
                    const exposed = [...atRisk.values()].filter((r) => r.source === n.id);
                    return (
                      <div key={n.id}>
                        <button className="font-medium text-zinc-100 hover:underline" onClick={() => setSelected(n.id)}>
                          {n.name}
                        </button>{" "}
                        <ServiceStatusPill status={n.status} />
                        <p className="text-xs text-zinc-400">
                          {exposed.length
                            ? `Possible impact on ${exposed.length} service${exposed.length === 1 ? "" : "s"} that depend on it: ${exposed.map((r) => nameOf(r.id)).join(", ")}.`
                            : "Nothing depends on it."}
                        </p>
                      </div>
                    );
                  })}
                  <p className="text-xs text-zinc-500">{map.data.note}</p>
                </div>
              )}
            </Card>
          )}
          <Card title="Legend">
            <GraphLegend blast={blastMode} />
          </Card>
        </div>
      </div>
    </div>
  );
}

function SelectedService({ id, risk, nameOf, onClose }: { id: number; risk?: AtRisk; nameOf: (id: number) => string; onClose: () => void }) {
  const detail = useApi<{ service: ServiceDetail }>(`/services/${id}`, (e) => e.type === "service.updated" || e.type.startsWith("incident."));
  const links = useApi<{ dependsOn: DependencyRow[]; dependents: DependencyRow[] }>(`/services/${id}/dependencies`, (e) => e.type === "service.updated");
  const s = detail.data?.service;
  return (
    <Card
      title={s?.name ?? "Service"}
      actions={
        <button className="text-xs text-zinc-400 hover:text-zinc-100" onClick={onClose}>
          Close
        </button>
      }
    >
      {detail.error ? (
        <ErrorState message={detail.error} onRetry={detail.reload} />
      ) : !s ? (
        <Loading />
      ) : (
        <div className="space-y-4 text-sm">
          <div className="space-y-1">
            <ServiceStatusPill status={s.status} />
            {s.description && <p className="text-zinc-400">{s.description}</p>}
            <p className="text-xs text-zinc-500">
              Team {s.team_name ?? "—"} · escalation {s.escalation_policy_name ?? "none"}
            </p>
          </div>
          {risk && (
            <p className="rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-xs text-amber-100">
              Possible impact: depends on {nameOf(risk.source)}, which is unhealthy ({describePath(risk.path, nameOf)}
              {risk.hard ? "" : ", through a soft dependency"}). Check its own alerts before assuming it&apos;s affected.
            </p>
          )}
          <div>
            <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">Open incidents</h3>
            {s.open_incidents.length === 0 ? (
              <p className="text-zinc-500">None</p>
            ) : (
              <ul className="space-y-1">
                {s.open_incidents.map((i) => (
                  <li key={i.number} className="flex items-center gap-2">
                    <SeverityBadge severity={i.severity} />
                    <Link href={`/incidents/${i.number}`} className="truncate text-zinc-200 hover:underline">
                      INC-{i.number} {i.title}
                    </Link>
                    <StatusBadge status={i.status} />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {links.data && (
            <>
              <DependencyList title="Depends on" rows={links.data.dependsOn} />
              <DependencyList title="Depended on by" rows={links.data.dependents} />
            </>
          )}
          <Link href={`/services/${id}`} className="inline-block text-sm font-medium text-sky-300 hover:underline">
            Open service page →
          </Link>
        </div>
      )}
    </Card>
  );
}

function DependencyList({ title, rows }: { title: string; rows: DependencyRow[] }) {
  return (
    <div>
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">{title}</h3>
      {rows.length === 0 ? (
        <p className="text-zinc-500">Nothing recorded</p>
      ) : (
        <ul className="space-y-0.5">
          {rows.map((r) => (
            <li key={r.dependencyId} className="flex items-center justify-between gap-2">
              <span className="truncate text-zinc-200">{r.name}</span>
              <span className="shrink-0 text-xs text-zinc-500">
                {DEPENDENCY_KIND_LABELS[r.kind]}
                {r.criticality === "soft" ? " · soft" : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
