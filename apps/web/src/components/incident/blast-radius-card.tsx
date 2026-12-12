"use client";

import Link from "next/link";
import { DEPENDENCY_KIND_LABELS } from "@irp/shared";
import { Card, ErrorState, Loading, ServiceStatusPill } from "@/components/ui";
import { useApi } from "@/lib/use-api";
import type { BlastRadiusEntryRow, BlastRadiusResponse } from "@/lib/types";

// What else this incident might touch, from the dependency map: the
// affected service(s), what depends on them directly and through others,
// and what they depend on (places to look for a cause).
export function BlastRadiusCard({ number }: { number: number }) {
  const radius = useApi<BlastRadiusResponse>(`/incidents/${number}/blast-radius`, (e) => e.type === "service.updated" || e.type.startsWith("incident."));
  const r = radius.data;
  const empty = r && !r.dependents.length && !r.potentiallyAffected.length && !r.upstream.length;

  return (
    <Card
      title="Blast radius"
      actions={
        <Link href={`/service-map?incident=${number}`} className="text-xs text-zinc-400 hover:text-zinc-100">
          View on map →
        </Link>
      }
    >
      {radius.error ? (
        <ErrorState message={radius.error} onRetry={radius.reload} />
      ) : !r ? (
        <Loading />
      ) : r.directlyAffected.length === 0 ? (
        <p className="text-sm text-zinc-500">This incident has no service on the map.</p>
      ) : (
        <div className="space-y-4 text-sm">
          <Section title="Directly affected">
            {r.directlyAffected.map((n) => (
              <li key={n.id} className="flex items-center justify-between gap-2">
                <Link href={`/services/${n.id}`} className="font-medium text-zinc-100 hover:underline">
                  {n.name}
                </Link>
                <ServiceStatusPill status={n.status} />
              </li>
            ))}
          </Section>
          {empty ? (
            <p className="text-zinc-500">
              No dependencies are recorded for {r.directlyAffected.map((n) => n.name).join(", ")}.{" "}
              <Link href={`/services/${r.directlyAffected[0]!.id}`} className="text-sky-300 hover:underline">
                Add them
              </Link>{" "}
              to see what else could be affected.
            </p>
          ) : (
            <>
              <Entries title="Dependent services" hint="depend on it directly" rows={r.dependents} />
              <Entries title="Potentially affected" hint="depend on it through other services" rows={r.potentiallyAffected} showPath />
              <Entries title="Possible upstream causes" hint="what it depends on; unhealthy ones first" rows={sortUpstream(r.upstream)} showPath />
              <p className="text-xs text-zinc-500">{r.note}</p>
            </>
          )}
        </div>
      )}
    </Card>
  );
}

const sortUpstream = (rows: BlastRadiusEntryRow[]) =>
  [...rows].sort((a, b) => Number(isBad(b)) - Number(isBad(a)) || a.depth - b.depth || a.name.localeCompare(b.name));
const isBad = (n: BlastRadiusEntryRow) => n.status === "outage" || n.status === "degraded" || n.openIncidents > 0;

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <div>
      <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">
        {title}
        {hint && <span className="ml-1 font-normal normal-case tracking-normal text-zinc-600">· {hint}</span>}
      </h3>
      <ul className="space-y-1">{children}</ul>
    </div>
  );
}

function Entries({ title, hint, rows, showPath }: { title: string; hint: string; rows: BlastRadiusEntryRow[]; showPath?: boolean }) {
  if (!rows.length) return null;
  return (
    <Section title={`${title} (${rows.length})`} hint={hint}>
      {rows.slice(0, 12).map((n) => (
        <li key={n.id}>
          <div className="flex items-center justify-between gap-2">
            <Link href={`/services/${n.id}`} className="truncate text-zinc-200 hover:underline">
              {n.name}
            </Link>
            <span className="flex shrink-0 items-center gap-2">
              {n.openIncidents > 0 && <span className="rounded bg-red-500/15 px-1 text-[11px] text-red-300">{n.openIncidents} open</span>}
              <ServiceStatusPill status={n.status} />
            </span>
          </div>
          <div className="text-xs text-zinc-500">
            {DEPENDENCY_KIND_LABELS[n.kind]}
            {n.hard ? "" : " · soft (may only degrade)"}
            {showPath && n.depth > 1 && <> · via {n.path.map((p) => p.name).join(" → ")}</>}
          </div>
        </li>
      ))}
      {rows.length > 12 && <li className="text-xs text-zinc-500">and {rows.length - 12} more on the map</li>}
    </Section>
  );
}
