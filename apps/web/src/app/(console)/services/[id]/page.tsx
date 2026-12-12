"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useMemo, useState, type FormEvent } from "react";
import {
  DEPENDENCY_CRITICALITIES,
  DEPENDENCY_CRITICALITY_LABELS,
  DEPENDENCY_KIND_LABELS,
  DEPENDENCY_KINDS,
  walk,
  type DependencyCriticality,
  type DependencyKind,
} from "@irp/shared";
import { ServiceGraph } from "@/components/service-map/service-graph";
import { Button, Card, Empty, ErrorState, inputClass, Loading, ServiceStatusPill, SeverityBadge, StatusBadge } from "@/components/ui";
import { apiFetch, patch, post } from "@/lib/api";
import { useUser } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { useApi } from "@/lib/use-api";
import type { DependencyRow, ServiceDetail, ServiceMapResponse } from "@/lib/types";

// One service: health, open incidents, what it depends on (admins add and
// remove dependencies here) and its neighbourhood in the dependency map.
export default function ServicePage() {
  const { id: raw } = useParams<{ id: string }>();
  const id = Number(raw);
  const router = useRouter();
  const user = useUser();
  const isAdmin = user?.role === "admin";
  const refresh = (e: { type: string }) => e.type === "service.updated" || e.type.startsWith("incident.");
  const detail = useApi<{ service: ServiceDetail }>(`/services/${id}`, refresh);
  const links = useApi<{ dependsOn: DependencyRow[]; dependents: DependencyRow[] }>(`/services/${id}/dependencies`, refresh);
  const map = useApi<ServiceMapResponse>("/service-map", refresh);

  // Two hops each way is enough context; the full map is one click away.
  const neighbourhood = useMemo(() => {
    if (!map.data) return null;
    const near = new Set([id, ...walk(map.data.edges, id, "upstream", 2).map((r) => r.id), ...walk(map.data.edges, id, "downstream", 2).map((r) => r.id)]);
    return {
      nodes: map.data.nodes.filter((n) => near.has(n.id)),
      edges: map.data.edges.filter((e) => near.has(e.from) && near.has(e.to)),
    };
  }, [map.data, id]);

  if (detail.error) return <ErrorState message={detail.error} onRetry={detail.reload} />;
  if (!detail.data) return <Loading />;
  const s = detail.data.service;
  const reload = () => {
    links.reload();
    map.reload();
  };

  return (
    <div className="space-y-5">
      <div>
        <Link href="/services" className="text-xs text-zinc-400 hover:text-zinc-100">
          ← Services
        </Link>
        <div className="mt-1 flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold">{s.name}</h1>
          <code className="text-xs text-zinc-500">{s.slug}</code>
          <ServiceStatusPill status={s.status} />
        </div>
        <p className="mt-1 text-sm text-zinc-400">
          {s.description && <>{s.description} · </>}Team {s.team_name ?? "—"} · escalation {s.escalation_policy_name ?? "none"} · last alert{" "}
          {timeAgo(s.last_alert_at)}
        </p>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <Card
          title="Neighbourhood"
          actions={
            <Link href="/service-map" className="text-xs text-zinc-400 hover:text-zinc-100">
              Full service map →
            </Link>
          }
        >
          {!neighbourhood ? (
            <Loading />
          ) : neighbourhood.edges.length === 0 ? (
            <Empty>No dependencies recorded for {s.name} yet.</Empty>
          ) : (
            <ServiceGraph
              nodes={neighbourhood.nodes}
              edges={neighbourhood.edges}
              selectedId={id}
              onSelect={(other) => other !== id && router.push(`/services/${other}`)}
              height={360}
            />
          )}
        </Card>

        <Card title={`Open incidents (${s.open_incidents.length})`}>
          {s.open_incidents.length === 0 ? (
            <Empty>No open incidents.</Empty>
          ) : (
            <ul className="space-y-2 text-sm">
              {s.open_incidents.map((i) => (
                <li key={i.number} className="flex items-center gap-2">
                  <SeverityBadge severity={i.severity} />
                  <Link href={`/incidents/${i.number}`} className="min-w-0 flex-1 truncate text-zinc-200 hover:underline">
                    INC-{i.number} {i.title}
                  </Link>
                  <StatusBadge status={i.status} />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card title="Depends on">
          {links.error ? (
            <ErrorState message={links.error} onRetry={links.reload} />
          ) : !links.data ? (
            <Loading />
          ) : (
            <div className="space-y-4">
              <DependencyTable serviceId={id} rows={links.data.dependsOn} editable={isAdmin} onChange={reload} />
              {isAdmin && map.data && (
                <AddDependency
                  serviceId={id}
                  candidates={map.data.nodes.filter((n) => n.id !== id && !links.data!.dependsOn.some((d) => d.id === n.id))}
                  onAdded={reload}
                />
              )}
            </div>
          )}
        </Card>
        <Card title="Depended on by">
          {!links.data ? (
            <Loading />
          ) : links.data.dependents.length === 0 ? (
            <Empty>Nothing depends on {s.name}.</Empty>
          ) : (
            <>
              <DependencyTable serviceId={id} rows={links.data.dependents} editable={false} onChange={reload} />
              <p className="mt-3 text-xs text-zinc-500">
                If {s.name} fails, these may be affected. Manage each relationship on the dependent service&apos;s page.
              </p>
            </>
          )}
        </Card>
      </div>
    </div>
  );
}

function DependencyTable({ serviceId, rows, editable, onChange }: { serviceId: number; rows: DependencyRow[]; editable: boolean; onChange: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<unknown>) => {
    setError(null);
    fn().then(onChange, (e: Error) => setError(e.message));
  };
  if (rows.length === 0) return <p className="text-sm text-zinc-500">Nothing recorded.</p>;
  return (
    <div className="space-y-2">
      {error && <ErrorState message={error} />}
      <table className="w-full text-left text-sm">
        <thead className="text-xs uppercase tracking-wide text-zinc-500">
          <tr>
            <th className="pb-2 pr-3 font-medium">Service</th>
            <th className="pb-2 pr-3 font-medium">Kind</th>
            <th className="pb-2 pr-3 font-medium">Criticality</th>
            {editable && <th className="pb-2 font-medium" />}
          </tr>
        </thead>
        <tbody className="divide-y divide-zinc-800">
          {rows.map((r) => (
            <tr key={r.dependencyId}>
              <td className="py-2 pr-3">
                <Link href={`/services/${r.id}`} className="font-medium text-zinc-100 hover:underline">
                  {r.name}
                </Link>{" "}
                <ServiceStatusPill status={r.status} />
                {r.description && <div className="text-xs text-zinc-500">{r.description}</div>}
              </td>
              <td className="py-2 pr-3 text-zinc-400">{DEPENDENCY_KIND_LABELS[r.kind]}</td>
              <td className="py-2 pr-3">
                {editable ? (
                  <select
                    className="rounded border border-zinc-700 bg-zinc-950 px-1.5 py-1 text-xs"
                    value={r.criticality}
                    aria-label={`Criticality of ${r.name}`}
                    onChange={(e) => run(() => patch(`/services/${serviceId}/dependencies/${r.dependencyId}`, { criticality: e.target.value }))}
                  >
                    {DEPENDENCY_CRITICALITIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="text-zinc-400">{r.criticality}</span>
                )}
              </td>
              {editable && (
                <td className="py-2 text-right">
                  <Button variant="ghost" onClick={() => run(() => apiFetch(`/services/${serviceId}/dependencies/${r.dependencyId}`, { method: "DELETE" }))}>
                    Remove
                  </Button>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AddDependency({ serviceId, candidates, onAdded }: { serviceId: number; candidates: { id: number; name: string }[]; onAdded: () => void }) {
  const [target, setTarget] = useState("");
  const [kind, setKind] = useState<DependencyKind>("api");
  const [criticality, setCriticality] = useState<DependencyCriticality>("hard");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await post(`/services/${serviceId}/dependencies`, { dependsOnServiceId: Number(target), kind, criticality, description });
      setTarget("");
      setDescription("");
      onAdded();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  if (candidates.length === 0) return <p className="text-xs text-zinc-500">Every other service is already a dependency.</p>;
  return (
    <form onSubmit={submit} className="space-y-2 border-t border-zinc-800 pt-4">
      <h3 className="text-xs font-medium uppercase tracking-wide text-zinc-500">Add a dependency</h3>
      {error && <ErrorState message={error} />}
      <select className={inputClass} value={target} onChange={(e) => setTarget(e.target.value)} required aria-label="Service it depends on">
        <option value="">Service it depends on…</option>
        {candidates.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      <div className="grid gap-2 sm:grid-cols-2">
        <select className={inputClass} value={kind} onChange={(e) => setKind(e.target.value as DependencyKind)} aria-label="Kind">
          {DEPENDENCY_KINDS.map((k) => (
            <option key={k} value={k}>
              {DEPENDENCY_KIND_LABELS[k]}
            </option>
          ))}
        </select>
        <select className={inputClass} value={criticality} onChange={(e) => setCriticality(e.target.value as DependencyCriticality)} aria-label="Criticality">
          {DEPENDENCY_CRITICALITIES.map((c) => (
            <option key={c} value={c}>
              {DEPENDENCY_CRITICALITY_LABELS[c]}
            </option>
          ))}
        </select>
      </div>
      <input className={inputClass} placeholder="What for? e.g. Reads sessions (optional)" maxLength={200} value={description} onChange={(e) => setDescription(e.target.value)} />
      <Button type="submit">Add dependency</Button>
    </form>
  );
}
