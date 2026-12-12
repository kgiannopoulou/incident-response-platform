"use client";

import { useState, type FormEvent } from "react";
import {
  MAINTENANCE_STATUSES,
  PUBLIC_IMPACTS,
  PUBLIC_INCIDENT_STATUSES,
  PUBLIC_POST_STATUS_LABEL,
  PUBLIC_SERVICE_STATUS_LABEL,
  PUBLIC_UPDATE_TEMPLATES,
  type PublicImpact,
  type PublicPostStatus,
} from "@irp/shared";
import { Button, cx, inputClass } from "@/components/ui";
import { post } from "@/lib/api";

// Forms for what responders publish to a status page: a new public
// incident, a maintenance window, and updates to either. Everything typed
// here is shown to customers as written, so the forms say so.

export type PageService = { id: number; name: string };

export type AdminPost = {
  id: string;
  kind: "incident" | "maintenance";
  title: string;
  impact: PublicImpact | "under_maintenance";
  status: PublicPostStatus;
  startedAt: string;
  resolvedAt: string | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  incidentNumber: number | null;
  affected: PageService[];
  updates: { id: number; status: PublicPostStatus; message: string; createdAt: string; author: string | null; notified: boolean }[];
};

const label = "block text-xs font-medium text-zinc-400";

function PublicNotice() {
  return <p className="text-xs text-amber-300/90">Shown publicly as written — no internal details, names or customer data.</p>;
}

function ServicePicker({ services, selected, onChange }: { services: PageService[]; selected: number[]; onChange: (ids: number[]) => void }) {
  if (services.length === 0) return <p className="text-xs text-zinc-500">This page has no services yet; an admin adds them under Public services.</p>;
  return (
    <div className="flex flex-wrap gap-2">
      {services.map((s) => {
        const on = selected.includes(s.id);
        return (
          <label key={s.id} className={cx("flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs", on ? "border-zinc-400 bg-zinc-800 text-zinc-100" : "border-zinc-700 text-zinc-400")}>
            <input type="checkbox" checked={on} onChange={() => onChange(on ? selected.filter((x) => x !== s.id) : [...selected, s.id])} />
            {s.name}
          </label>
        );
      })}
    </div>
  );
}

function useSubmit(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onDone();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

// datetime-local value (local time) <-> ISO
const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function IncidentComposer({
  pageId,
  services,
  incidentNumber,
  defaultServiceIds = [],
  onDone,
  onCancel,
}: {
  pageId: number;
  services: PageService[];
  incidentNumber?: number;
  defaultServiceIds?: number[];
  onDone: () => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState("");
  const [impact, setImpact] = useState<PublicImpact>("degraded_performance");
  const [status, setStatus] = useState<(typeof PUBLIC_INCIDENT_STATUSES)[number]>("investigating");
  const [message, setMessage] = useState(PUBLIC_UPDATE_TEMPLATES.investigating);
  const [serviceIds, setServiceIds] = useState<number[]>(defaultServiceIds);
  const [linked, setLinked] = useState(incidentNumber ? String(incidentNumber) : "");
  const [notify, setNotify] = useState(true);
  const { busy, error, run } = useSubmit(onDone);

  function submit(e: FormEvent) {
    e.preventDefault();
    run(() =>
      post(`/status-pages/${pageId}/incidents`, {
        title,
        impact,
        status,
        message,
        serviceIds,
        notify,
        ...(linked ? { incidentNumber: Number(linked) } : {}),
      })
    );
  }

  return (
    <form onSubmit={submit} className="@container space-y-3 rounded-md border border-zinc-700 p-3">
      <PublicNotice />
      <label className={label}>
        Public title
        <input className={inputClass} required maxLength={200} placeholder="e.g. Card payments are failing for some customers" value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <div className="grid gap-3 @lg:grid-cols-3">
        <label className={label}>
          Impact
          <select className={inputClass} value={impact} onChange={(e) => setImpact(e.target.value as PublicImpact)}>
            {PUBLIC_IMPACTS.map((i) => (
              <option key={i} value={i}>
                {PUBLIC_SERVICE_STATUS_LABEL[i]}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Status
          <select
            className={inputClass}
            value={status}
            onChange={(e) => {
              const next = e.target.value as typeof status;
              if (message === PUBLIC_UPDATE_TEMPLATES[status]) setMessage(PUBLIC_UPDATE_TEMPLATES[next]);
              setStatus(next);
            }}
          >
            {PUBLIC_INCIDENT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {PUBLIC_POST_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Internal incident (optional)
          <input
            className={inputClass}
            inputMode="numeric"
            placeholder="INC number"
            disabled={incidentNumber !== undefined}
            value={linked}
            onChange={(e) => setLinked(e.target.value.replace(/\D/g, ""))}
          />
        </label>
      </div>
      <label className={label}>
        Message
        <textarea className={cx(inputClass, "min-h-20")} required maxLength={5000} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <div className="space-y-1">
        <span className={label}>Affected services</span>
        <ServicePicker services={services} selected={serviceIds} onChange={setServiceIds} />
      </div>
      <label className="flex items-center gap-2 text-xs text-zinc-300">
        <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Email subscribers
      </label>
      {error && <p className="text-xs text-red-300">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !title || serviceIds.length === 0}>
          {busy ? "Publishing…" : "Publish"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function MaintenanceComposer({ pageId, services, onDone, onCancel }: { pageId: number; services: PageService[]; onDone: () => void; onCancel: () => void }) {
  const [initial] = useState(() => {
    const start = new Date(Date.now() + 24 * 3600_000);
    start.setMinutes(0, 0, 0);
    return { start: toLocalInput(start), end: toLocalInput(new Date(start.getTime() + 2 * 3600_000)) };
  });
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState(PUBLIC_UPDATE_TEMPLATES.scheduled);
  const [start, setStart] = useState(initial.start);
  const [end, setEnd] = useState(initial.end);
  const [serviceIds, setServiceIds] = useState<number[]>([]);
  const [notify, setNotify] = useState(true);
  const { busy, error, run } = useSubmit(onDone);

  function submit(e: FormEvent) {
    e.preventDefault();
    run(() =>
      post(`/status-pages/${pageId}/maintenance`, {
        title,
        message,
        scheduledStart: new Date(start).toISOString(),
        scheduledEnd: new Date(end).toISOString(),
        serviceIds,
        notify,
      })
    );
  }

  return (
    <form onSubmit={submit} className="@container space-y-3 rounded-md border border-zinc-700 p-3">
      <PublicNotice />
      <label className={label}>
        Title
        <input className={inputClass} required maxLength={200} placeholder="e.g. Database upgrade" value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <div className="grid gap-3 @md:grid-cols-2">
        <label className={label}>
          Starts (your time)
          <input type="datetime-local" className={inputClass} required value={start} onChange={(e) => setStart(e.target.value)} />
        </label>
        <label className={label}>
          Ends (your time)
          <input type="datetime-local" className={inputClass} required value={end} onChange={(e) => setEnd(e.target.value)} />
        </label>
      </div>
      <label className={label}>
        Message
        <textarea className={cx(inputClass, "min-h-20")} required maxLength={5000} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <div className="space-y-1">
        <span className={label}>Affected services</span>
        <ServicePicker services={services} selected={serviceIds} onChange={setServiceIds} />
      </div>
      <p className="text-xs text-zinc-500">It moves to “In progress” at the start time and to “Completed” at the end time automatically, emailing subscribers each time.</p>
      <label className="flex items-center gap-2 text-xs text-zinc-300">
        <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Email subscribers now
      </label>
      {error && <p className="text-xs text-red-300">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy || !title || serviceIds.length === 0}>
          {busy ? "Scheduling…" : "Schedule"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

export function UpdateComposer({ pageId, post: target, onDone, onCancel }: { pageId: number; post: AdminPost; onDone: () => void; onCancel: () => void }) {
  const statuses: readonly PublicPostStatus[] = target.kind === "incident" ? PUBLIC_INCIDENT_STATUSES : MAINTENANCE_STATUSES.filter((s) => s !== "scheduled");
  const suggested = statuses[Math.min(statuses.indexOf(target.status) + 1, statuses.length - 1)] ?? statuses[0];
  const [status, setStatus] = useState<PublicPostStatus>(suggested);
  const [message, setMessage] = useState(PUBLIC_UPDATE_TEMPLATES[suggested]);
  const [impact, setImpact] = useState<PublicImpact | "">("");
  const [notify, setNotify] = useState(true);
  const { busy, error, run } = useSubmit(onDone);

  function submit(e: FormEvent) {
    e.preventDefault();
    run(() => post(`/status-pages/${pageId}/posts/${target.id}/updates`, { status, message, notify, ...(impact ? { impact } : {}) }));
  }

  return (
    <form onSubmit={submit} className="@container mt-2 space-y-2 rounded-md border border-zinc-700 p-3">
      <PublicNotice />
      <div className="grid gap-2 @md:grid-cols-2">
        <label className={label}>
          Status
          <select
            className={inputClass}
            value={status}
            onChange={(e) => {
              const next = e.target.value as PublicPostStatus;
              if (message === PUBLIC_UPDATE_TEMPLATES[status]) setMessage(PUBLIC_UPDATE_TEMPLATES[next]);
              setStatus(next);
            }}
          >
            {statuses.map((s) => (
              <option key={s} value={s}>
                {PUBLIC_POST_STATUS_LABEL[s]}
              </option>
            ))}
          </select>
        </label>
        {target.kind === "incident" && (
          <label className={label}>
            Impact
            <select className={inputClass} value={impact} onChange={(e) => setImpact(e.target.value as PublicImpact | "")}>
              <option value="">Keep ({PUBLIC_SERVICE_STATUS_LABEL[target.impact]})</option>
              {PUBLIC_IMPACTS.filter((i) => i !== target.impact).map((i) => (
                <option key={i} value={i}>
                  {PUBLIC_SERVICE_STATUS_LABEL[i]}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <label className={label}>
        Message
        <textarea className={cx(inputClass, "min-h-16")} required maxLength={5000} value={message} onChange={(e) => setMessage(e.target.value)} />
      </label>
      <label className="flex items-center gap-2 text-xs text-zinc-300">
        <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Email subscribers
      </label>
      {error && <p className="text-xs text-red-300">{error}</p>}
      <div className="flex gap-2">
        <Button type="submit" disabled={busy}>
          {busy ? "Posting…" : "Post update"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const POST_STATUS_STYLE: Record<PublicPostStatus, string> = {
  investigating: "bg-red-500/15 text-red-300",
  identified: "bg-orange-500/15 text-orange-300",
  monitoring: "bg-sky-500/15 text-sky-300",
  resolved: "bg-emerald-500/15 text-emerald-300",
  scheduled: "bg-zinc-500/15 text-zinc-300",
  in_progress: "bg-sky-500/15 text-sky-300",
  completed: "bg-emerald-500/15 text-emerald-300",
  cancelled: "bg-zinc-500/15 text-zinc-400",
};

export function PostStatusBadge({ status }: { status: PublicPostStatus }) {
  return <span className={cx("rounded px-1.5 py-0.5 text-[11px] font-medium", POST_STATUS_STYLE[status])}>{PUBLIC_POST_STATUS_LABEL[status]}</span>;
}
