"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { slugify } from "@irp/shared";
import { Button, Card, cx, Empty, ErrorState, inputClass, Loading } from "@/components/ui";
import { post } from "@/lib/api";
import { useUser } from "@/lib/auth";
import { timeAgo } from "@/lib/format";
import { useApi } from "@/lib/use-api";

// Status pages: the public, customer-facing view of service health.
// Admins create and configure them; responders publish incidents and
// maintenance from the editor or from an incident's page.

type Summary = {
  id: number;
  slug: string;
  name: string;
  description: string;
  published: boolean;
  autoStatus: boolean;
  subscriptionsEnabled: boolean;
  updatedAt: string;
  serviceCount: number;
  subscriberCount: number;
  activePosts: number;
};

export default function StatusPagesPage() {
  const me = useUser();
  const isAdmin = me?.role === "admin";
  const pages = useApi<{ statusPages: Summary[] }>("/status-pages", (e) => e.type === "status_page.updated");

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold text-zinc-100">Status pages</h1>
        <p className="text-sm text-zinc-400">
          A public page per audience showing service health, incidents and maintenance — only what you choose to publish, never the internal dashboard.
        </p>
      </div>

      {isAdmin && <CreatePage onCreated={pages.reload} />}

      {pages.error ? (
        <ErrorState message={pages.error} onRetry={pages.reload} />
      ) : !pages.data ? (
        <Loading />
      ) : pages.data.statusPages.length === 0 ? (
        <Card>
          <Empty>{isAdmin ? "No status pages yet. Create one above." : "No status pages yet. An admin can create one."}</Empty>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {pages.data.statusPages.map((p) => (
            <Card
              key={p.id}
              title={
                <Link href={`/status-pages/${p.id}`} className="hover:underline">
                  {p.name}
                </Link>
              }
              actions={
                <span className={cx("rounded px-1.5 py-0.5 text-[11px] font-medium", p.published ? "bg-emerald-500/15 text-emerald-300" : "bg-zinc-700/50 text-zinc-400")}>
                  {p.published ? "Published" : "Draft"}
                </span>
              }
            >
              <p className="font-mono text-xs text-zinc-400">/status/{p.slug}</p>
              {p.description && <p className="mt-1 text-sm text-zinc-300">{p.description}</p>}
              <p className="mt-3 text-xs text-zinc-500">
                {p.serviceCount} public service{p.serviceCount === 1 ? "" : "s"} · {p.subscriberCount} subscriber{p.subscriberCount === 1 ? "" : "s"} ·{" "}
                {p.activePosts ? <span className="text-amber-300">{p.activePosts} active</span> : "nothing active"} · updated {timeAgo(p.updatedAt)}
              </p>
              <div className="mt-3 flex gap-3 text-sm">
                <Link href={`/status-pages/${p.id}`} className="text-zinc-100 underline">
                  {isAdmin ? "Configure" : "Open"}
                </Link>
                {p.published && (
                  <a href={`/status/${p.slug}`} target="_blank" rel="noopener" className="text-zinc-400 underline">
                    View public page ↗
                  </a>
                )}
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}

function CreatePage({ onCreated }: { onCreated: () => void }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { statusPage } = await post<{ statusPage: { id: number } }>("/status-pages", { name, slug });
      onCreated();
      router.push(`/status-pages/${statusPage.id}`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="New status page">
      <form onSubmit={submit} className="flex flex-wrap items-end gap-3">
        <label className="block min-w-48 flex-1 text-xs font-medium text-zinc-400">
          Name
          <input
            className={inputClass}
            required
            maxLength={80}
            placeholder="Acme Status"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (!slugEdited) setSlug(slugify(e.target.value).slice(0, 50));
            }}
          />
        </label>
        <label className="block min-w-48 flex-1 text-xs font-medium text-zinc-400">
          URL
          <div className="flex items-center gap-1">
            <span className="font-mono text-xs text-zinc-500">/status/</span>
            <input
              className={cx(inputClass, "font-mono")}
              required
              pattern="[a-z0-9][a-z0-9\-]{0,48}[a-z0-9]"
              title="2–50 lower-case letters, digits and dashes"
              value={slug}
              onChange={(e) => {
                setSlugEdited(true);
                setSlug(e.target.value.toLowerCase());
              }}
            />
          </div>
        </label>
        <Button type="submit" disabled={busy || !name || !slug}>
          {busy ? "Creating…" : "Create"}
        </Button>
      </form>
      {error && <p className="mt-2 text-sm text-red-300">{error}</p>}
      <p className="mt-2 text-xs text-zinc-500">New pages start as drafts: nothing is public until you publish.</p>
    </Card>
  );
}
