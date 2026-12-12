"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState, type ChangeEvent, type FormEvent } from "react";
import { PUBLIC_SERVICE_STATUS_LABEL, type ServiceStatus } from "@irp/shared";
import { IncidentComposer, MaintenanceComposer, PostStatusBadge, UpdateComposer, type AdminPost, type PageService } from "@/components/status/composer";
import { Button, Card, cx, Empty, ErrorState, inputClass, Loading, ServiceStatusPill } from "@/components/ui";
import { apiFetch, patch, put } from "@/lib/api";
import { useUser } from "@/lib/auth";
import { dateTime, timeAgo } from "@/lib/format";
import { useApi } from "@/lib/use-api";

// One status page: settings, logo and public services (admins), the
// incidents and maintenance on it (responders), and subscribers (admins).

type StatusPage = {
  id: number;
  slug: string;
  name: string;
  description: string;
  logo: string | null;
  supportUrl: string | null;
  published: boolean;
  autoStatus: boolean;
  subscriptionsEnabled: boolean;
  updatedAt: string;
};

type PublicService = { id: number; serviceId: number; serviceName: string; displayName: string; description: string; internalStatus: ServiceStatus };

type Detail = {
  statusPage: StatusPage;
  services: PublicService[];
  posts: AdminPost[];
  subscribers: { confirmed: number; pending: number; unsubscribed: number };
};

const label = "block text-xs font-medium text-zinc-400";

export default function StatusPageEditor() {
  const id = Number(useParams<{ id: string }>().id);
  const me = useUser();
  const isAdmin = me?.role === "admin";
  const detail = useApi<Detail>(`/status-pages/${id}`, (e) => e.type === "status_page.updated" && e.statusPageId === id);

  if (detail.error) return <ErrorState message={detail.error} onRetry={detail.reload} />;
  if (!detail.data) return <Loading />;
  const { statusPage: page, services, posts, subscribers } = detail.data;
  const pageServices: PageService[] = services.map((s) => ({ id: s.id, name: s.displayName }));
  const publicUrl = `/status/${page.slug}`;

  return (
    <div className="space-y-5">
      <div className="text-sm text-zinc-500">
        <Link href="/status-pages" className="hover:underline">
          Status pages
        </Link>{" "}
        / {page.name}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-xl font-semibold text-zinc-100">{page.name}</h1>
        <span className={cx("rounded px-1.5 py-0.5 text-[11px] font-medium", page.published ? "bg-emerald-500/15 text-emerald-300" : "bg-zinc-700/50 text-zinc-400")}>
          {page.published ? "Published" : "Draft — not public"}
        </span>
        <a href={publicUrl} target="_blank" rel="noopener" className="ml-auto font-mono text-sm text-zinc-300 underline">
          {publicUrl} ↗
        </a>
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          <PostsCard pageId={page.id} posts={posts} services={pageServices} isAdmin={isAdmin} reload={detail.reload} />
          <ServicesCard key={`services-${page.updatedAt}`} pageId={page.id} current={services} isAdmin={isAdmin} onSaved={detail.reload} />
        </div>
        <div className="space-y-5">
          <SettingsCard key={`settings-${page.updatedAt}`} page={page} isAdmin={isAdmin} onSaved={detail.reload} />
          <LogoCard page={page} isAdmin={isAdmin} onSaved={detail.reload} />
          {isAdmin && <SubscribersCard pageId={page.id} counts={subscribers} />}
          {isAdmin && <DangerCard page={page} />}
        </div>
      </div>
    </div>
  );
}

function useAction(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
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
  };
  return { busy, error, run };
}

function SettingsCard({ page, isAdmin, onSaved }: { page: StatusPage; isAdmin: boolean; onSaved: () => void }) {
  const [form, setForm] = useState({
    name: page.name,
    slug: page.slug,
    description: page.description,
    supportUrl: page.supportUrl ?? "",
    published: page.published,
    autoStatus: page.autoStatus,
    subscriptionsEnabled: page.subscriptionsEnabled,
  });
  const { busy, error, run } = useAction(onSaved);
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((f) => ({ ...f, [key]: value }));

  function submit(e: FormEvent) {
    e.preventDefault();
    run(() => patch(`/status-pages/${page.id}`, { ...form, supportUrl: form.supportUrl.trim() || null }));
  }

  return (
    <Card title="Page settings">
      <form onSubmit={submit} className="space-y-3">
        <fieldset disabled={!isAdmin} className="space-y-3">
          <label className={label}>
            Name
            <input className={inputClass} required maxLength={80} value={form.name} onChange={(e) => set("name", e.target.value)} />
          </label>
          <label className={label}>
            URL slug
            <input className={cx(inputClass, "font-mono")} required value={form.slug} onChange={(e) => set("slug", e.target.value.toLowerCase())} />
          </label>
          <label className={label}>
            Description
            <textarea className={cx(inputClass, "min-h-16")} maxLength={500} value={form.description} onChange={(e) => set("description", e.target.value)} />
          </label>
          <label className={label}>
            Support link (https, optional)
            <input className={inputClass} type="url" placeholder="https://support.example.com" value={form.supportUrl} onChange={(e) => set("supportUrl", e.target.value)} />
          </label>
          <Toggle checked={form.published} onChange={(v) => set("published", v)} title="Published" help="Anyone with the link can see the page. Off: it is a 404." />
          <Toggle
            checked={form.autoStatus}
            onChange={(v) => set("autoStatus", v)}
            title="Automatic service status"
            help="Service states follow open incidents (SEV1 major outage, SEV2 partial, SEV3 degraded). Only the state is shown — never incident details. Off: only published posts change the page."
          />
          <Toggle checked={form.subscriptionsEnabled} onChange={(v) => set("subscriptionsEnabled", v)} title="Email subscriptions" help="Visitors can subscribe (double opt-in) to updates." />
        </fieldset>
        {error && <p className="text-xs text-red-300">{error}</p>}
        {isAdmin ? (
          <Button type="submit" disabled={busy}>
            {busy ? "Saving…" : "Save settings"}
          </Button>
        ) : (
          <p className="text-xs text-zinc-500">Only admins can change page settings.</p>
        )}
      </form>
    </Card>
  );
}

function Toggle({ checked, onChange, title, help }: { checked: boolean; onChange: (v: boolean) => void; title: string; help: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-2 text-sm text-zinc-200">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {title}
        <span className="block text-xs text-zinc-500">{help}</span>
      </span>
    </label>
  );
}

function LogoCard({ page, isAdmin, onSaved }: { page: StatusPage; isAdmin: boolean; onSaved: () => void }) {
  const { busy, error, run } = useAction(onSaved);
  const [localError, setLocalError] = useState<string | null>(null);

  function pick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    setLocalError(null);
    if (!file) return;
    if (file.size > 65_536) return setLocalError("The logo must be at most 64 KB.");
    const reader = new FileReader();
    reader.onload = () => run(() => put(`/status-pages/${page.id}/logo`, { dataUrl: String(reader.result) }));
    reader.readAsDataURL(file);
  }

  return (
    <Card title="Logo">
      <div className="flex items-center gap-4">
        <div className="grid h-16 w-28 place-items-center rounded-md border border-zinc-700 bg-white">
          {page.logo ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={page.logo} alt="Status page logo" className="max-h-14 max-w-24 object-contain" />
          ) : (
            <span className="text-xs text-zinc-400">No logo</span>
          )}
        </div>
        {isAdmin && (
          <div className="space-y-2 text-sm">
            <label className="inline-block cursor-pointer rounded-md border border-zinc-700 px-3 py-1.5 text-zinc-200 hover:bg-zinc-800">
              {busy ? "Uploading…" : page.logo ? "Replace" : "Upload"}
              <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden" onChange={pick} disabled={busy} />
            </label>
            {page.logo && (
              <button className="ml-2 text-xs text-zinc-400 underline" onClick={() => run(() => apiFetch(`/status-pages/${page.id}/logo`, { method: "DELETE" }))}>
                Remove
              </button>
            )}
          </div>
        )}
      </div>
      <p className="mt-2 text-xs text-zinc-500">PNG, JPEG or WebP, up to 64 KB.</p>
      {(localError || error) && <p className="mt-1 text-xs text-red-300">{localError ?? error}</p>}
    </Card>
  );
}

type Row = { serviceId: number; name: string; status: ServiceStatus; on: boolean; displayName: string; description: string };

function ServicesCard({ pageId, current, isAdmin, onSaved }: { pageId: number; current: PublicService[]; isAdmin: boolean; onSaved: () => void }) {
  const all = useApi<{ services: { id: number; name: string; status: ServiceStatus }[] }>(isAdmin ? "/services" : null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const { busy, error, run } = useAction(onSaved);

  // Selected services first (in page order), then the rest alphabetically.
  const base: Row[] | null = all.data
    ? [
        ...current
          .map((c) => ({ c, s: all.data!.services.find((s) => s.id === c.serviceId) }))
          .filter(({ s }) => s)
          .map(({ c, s }) => ({ serviceId: c.serviceId, name: s!.name, status: s!.status, on: true, displayName: c.displayName, description: c.description })),
        ...all.data.services
          .filter((s) => !current.some((c) => c.serviceId === s.id))
          .map((s) => ({ serviceId: s.id, name: s.name, status: s.status, on: false, displayName: s.name, description: "" })),
      ]
    : null;
  const list = rows ?? base;

  const update = (i: number, patchRow: Partial<Row>) => setRows((list ?? []).map((r, j) => (j === i ? { ...r, ...patchRow } : r)));
  const move = (i: number, by: -1 | 1) => {
    const next = [...(list ?? [])];
    const j = i + by;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    setRows(next);
  };

  if (!isAdmin) {
    return (
      <Card title="Public services">
        {current.length === 0 ? (
          <Empty>No public services yet.</Empty>
        ) : (
          <ul className="space-y-1 text-sm">
            {current.map((s) => (
              <li key={s.id} className="flex items-center justify-between">
                <span className="text-zinc-200">{s.displayName}</span>
                <ServiceStatusPill status={s.internalStatus} />
              </li>
            ))}
          </ul>
        )}
      </Card>
    );
  }

  return (
    <Card title="Public services" actions={<span className="text-xs text-zinc-500">Choose what customers see, and what it is called</span>}>
      {all.error ? (
        <ErrorState message={all.error} onRetry={all.reload} />
      ) : !list ? (
        <Loading />
      ) : list.length === 0 ? (
        <Empty>No services in this organization yet.</Empty>
      ) : (
        <div className="space-y-2">
          {list.map((r, i) => (
            <div key={r.serviceId} className={cx("grid items-center gap-2 rounded-md border px-3 py-2 sm:grid-cols-[auto_1fr_1fr_auto]", r.on ? "border-zinc-600" : "border-zinc-800 opacity-70")}>
              <label className="flex items-center gap-2 text-sm text-zinc-200">
                <input type="checkbox" checked={r.on} onChange={(e) => update(i, { on: e.target.checked })} />
                <span className="w-40 truncate" title={r.name}>
                  {r.name}
                </span>
              </label>
              <input
                className={inputClass}
                aria-label={`Public name for ${r.name}`}
                placeholder="Public name"
                maxLength={80}
                disabled={!r.on}
                value={r.displayName}
                onChange={(e) => update(i, { displayName: e.target.value })}
              />
              <input
                className={inputClass}
                aria-label={`Public description for ${r.name}`}
                placeholder="Description (optional)"
                maxLength={200}
                disabled={!r.on}
                value={r.description}
                onChange={(e) => update(i, { description: e.target.value })}
              />
              <div className="flex gap-1">
                <Button type="button" variant="ghost" className="px-2" aria-label="Move up" onClick={() => move(i, -1)}>
                  ↑
                </Button>
                <Button type="button" variant="ghost" className="px-2" aria-label="Move down" onClick={() => move(i, 1)}>
                  ↓
                </Button>
              </div>
            </div>
          ))}
          <p className="text-xs text-zinc-500">Internal names stay internal: the public page shows only the public name.</p>
          {error && <p className="text-xs text-red-300">{error}</p>}
          <Button
            disabled={busy || list.some((r) => r.on && !r.displayName.trim())}
            onClick={() =>
              run(async () => {
                await put(`/status-pages/${pageId}/services`, {
                  services: list.filter((r) => r.on).map((r) => ({ serviceId: r.serviceId, displayName: r.displayName.trim(), description: r.description.trim() })),
                });
                setRows(null);
              })
            }
          >
            {busy ? "Saving…" : "Save services"}
          </Button>
        </div>
      )}
    </Card>
  );
}

function PostsCard({ pageId, posts, services, isAdmin, reload }: { pageId: number; posts: AdminPost[]; services: PageService[]; isAdmin: boolean; reload: () => void }) {
  const [composer, setComposer] = useState<"incident" | "maintenance" | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = posts.filter((p) => !["resolved", "completed", "cancelled"].includes(p.status));
  const closed = posts.filter((p) => ["resolved", "completed", "cancelled"].includes(p.status));

  async function remove(p: AdminPost) {
    if (!window.confirm(`Remove "${p.title}" from the public page? This can't be undone.`)) return;
    try {
      await apiFetch(`/status-pages/${pageId}/posts/${p.id}`, { method: "DELETE" });
      reload();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const item = (p: AdminPost) => (
    <li key={p.id} className="rounded-md border border-zinc-800 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <PostStatusBadge status={p.status} />
        <span className="font-medium text-zinc-100">{p.title}</span>
        <span className="text-xs text-zinc-500">
          {p.kind === "maintenance" && p.scheduledStart && p.scheduledEnd
            ? `${dateTime(p.scheduledStart)} – ${dateTime(p.scheduledEnd)}`
            : `${PUBLIC_SERVICE_STATUS_LABEL[p.impact]} · ${timeAgo(p.startedAt)}`}
        </span>
        {p.incidentNumber && (
          <Link href={`/incidents/${p.incidentNumber}`} className="text-xs text-zinc-400 underline">
            INC-{p.incidentNumber}
          </Link>
        )}
        <span className="ml-auto flex gap-2 text-xs">
          {!(p.kind === "maintenance" && ["completed", "cancelled"].includes(p.status)) && (
            <button className="text-zinc-200 underline" onClick={() => setUpdating(updating === p.id ? null : p.id)}>
              Post update
            </button>
          )}
          {isAdmin && (
            <button className="text-red-300 underline" onClick={() => remove(p)}>
              Remove
            </button>
          )}
        </span>
      </div>
      <p className="mt-1 text-xs text-zinc-500">Affects {p.affected.map((s) => s.name).join(", ") || "—"}</p>
      {p.updates[0] && (
        <p className="mt-1 text-sm text-zinc-300">
          {p.updates[0].message}{" "}
          <span className="text-xs text-zinc-500">
            — {p.updates[0].author ?? "automatic"}, {timeAgo(p.updates[0].createdAt)}
            {p.updates[0].notified ? " · emailed" : ""}
          </span>
        </p>
      )}
      {updating === p.id && (
        <UpdateComposer
          pageId={pageId}
          post={p}
          onCancel={() => setUpdating(null)}
          onDone={() => {
            setUpdating(null);
            reload();
          }}
        />
      )}
    </li>
  );

  return (
    <Card
      title="Incidents & maintenance"
      actions={
        <div className="flex gap-2">
          <Button variant="ghost" onClick={() => setComposer(composer === "incident" ? null : "incident")}>
            Publish incident
          </Button>
          <Button variant="ghost" onClick={() => setComposer(composer === "maintenance" ? null : "maintenance")}>
            Schedule maintenance
          </Button>
        </div>
      }
    >
      <div className="space-y-4">
        {composer === "incident" && (
          <IncidentComposer
            pageId={pageId}
            services={services}
            onCancel={() => setComposer(null)}
            onDone={() => {
              setComposer(null);
              reload();
            }}
          />
        )}
        {composer === "maintenance" && (
          <MaintenanceComposer
            pageId={pageId}
            services={services}
            onCancel={() => setComposer(null)}
            onDone={() => {
              setComposer(null);
              reload();
            }}
          />
        )}
        {error && <p className="text-xs text-red-300">{error}</p>}
        {open.length === 0 && closed.length === 0 ? (
          <Empty>Nothing published yet.</Empty>
        ) : (
          <>
            {open.length > 0 && <ul className="space-y-2">{open.map(item)}</ul>}
            {closed.length > 0 && (
              <details>
                <summary className="cursor-pointer text-xs text-zinc-400">Past ({closed.length})</summary>
                <ul className="mt-2 space-y-2">{closed.map(item)}</ul>
              </details>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

type Subscriber = { id: number; email: string; state: "pending" | "confirmed" | "unsubscribed"; createdAt: string };

function SubscribersCard({ pageId, counts }: { pageId: number; counts: Detail["subscribers"] }) {
  const [show, setShow] = useState(false);
  const list = useApi<{ subscribers: Subscriber[] }>(show ? `/status-pages/${pageId}/subscribers` : null);
  const { error, run } = useAction(list.reload);

  return (
    <Card title="Subscribers">
      <p className="text-sm text-zinc-300">
        {counts.confirmed} confirmed · {counts.pending} pending · {counts.unsubscribed} unsubscribed
      </p>
      <button className="mt-2 text-xs text-zinc-400 underline" onClick={() => setShow(!show)}>
        {show ? "Hide list" : "Show list"}
      </button>
      {show &&
        (list.error ? (
          <ErrorState message={list.error} onRetry={list.reload} />
        ) : !list.data ? (
          <Loading />
        ) : (
          <ul className="mt-2 max-h-64 space-y-1 overflow-auto text-xs">
            {list.data.subscribers.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-2">
                <span className="truncate text-zinc-300">{s.email}</span>
                <span className="flex items-center gap-2 text-zinc-500">
                  {s.state}
                  <button className="text-red-300 underline" onClick={() => run(() => apiFetch(`/status-pages/${pageId}/subscribers/${s.id}`, { method: "DELETE" }))}>
                    remove
                  </button>
                </span>
              </li>
            ))}
            {list.data.subscribers.length === 0 && <li className="text-zinc-500">No subscribers yet.</li>}
          </ul>
        ))}
      {error && <p className="mt-1 text-xs text-red-300">{error}</p>}
    </Card>
  );
}

function DangerCard({ page }: { page: StatusPage }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  async function remove() {
    if (!window.confirm(`Delete the status page "${page.name}"? Its posts and subscribers are deleted too.`)) return;
    try {
      await apiFetch(`/status-pages/${page.id}`, { method: "DELETE" });
      router.push("/status-pages");
    } catch (err) {
      setError((err as Error).message);
    }
  }
  return (
    <Card title="Delete page">
      <p className="text-xs text-zinc-500">Removes the public page, its incident history and its subscribers.</p>
      <Button variant="danger" className="mt-2" onClick={remove}>
        Delete status page
      </Button>
      {error && <p className="mt-1 text-xs text-red-300">{error}</p>}
    </Card>
  );
}
