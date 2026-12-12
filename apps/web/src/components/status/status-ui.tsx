import Link from "next/link";
import type { ReactNode } from "react";
import {
  PUBLIC_POST_STATUS_LABEL,
  PUBLIC_SERVICE_STATUS_LABEL,
  type PublicServiceStatus,
  type PublicStatusDay,
  type PublicStatusPage,
  type PublicStatusPost,
} from "@irp/shared";

// Building blocks of the public status pages (server components, light
// theme). They render only the public API's shapes from @irp/shared, which
// carry nothing but published information.

export const STATUS_COLOR: Record<PublicServiceStatus, { dot: string; bar: string; text: string; banner: string }> = {
  operational: { dot: "bg-emerald-500", bar: "bg-emerald-500", text: "text-emerald-700", banner: "bg-emerald-600" },
  under_maintenance: { dot: "bg-sky-500", bar: "bg-sky-500", text: "text-sky-700", banner: "bg-sky-600" },
  degraded_performance: { dot: "bg-amber-400", bar: "bg-amber-400", text: "text-amber-700", banner: "bg-amber-500" },
  partial_outage: { dot: "bg-orange-500", bar: "bg-orange-500", text: "text-orange-700", banner: "bg-orange-600" },
  major_outage: { dot: "bg-red-600", bar: "bg-red-600", text: "text-red-700", banner: "bg-red-600" },
};

// Times are shown in UTC: the page is rendered on the server and read
// worldwide, and a status page's readers compare notes across time zones.
export function utc(iso: string, withDate = true) {
  const d = new Date(iso);
  const date = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "UTC" });
  return withDate ? `${date}, ${time} UTC` : `${time} UTC`;
}

export function StatusDot({ status }: { status: PublicServiceStatus }) {
  return <span aria-hidden className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${STATUS_COLOR[status].dot}`} />;
}

export function PageShell({ page, children }: { page: PublicStatusPage["page"]; children: ReactNode }) {
  return (
    <div className="status-page min-h-screen bg-slate-50 text-zinc-900">
      <header className="border-b border-zinc-200 bg-white">
        <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-4 px-5 py-5">
          <Link href={`/status/${page.slug}`} className="flex items-center gap-3">
            {page.logo ? (
              // A data: URL validated server-side as PNG / JPEG / WebP; next/image adds nothing for it.
              // eslint-disable-next-line @next/next/no-img-element
              <img src={page.logo} alt="" className="h-9 w-auto max-w-[160px] object-contain" />
            ) : null}
            <span className="text-xl font-semibold tracking-tight">{page.name}</span>
          </Link>
          <nav className="ml-auto flex items-center gap-4 text-sm">
            {page.subscriptionsEnabled && (
              <a href={`/status/${page.slug}#subscribe`} className="rounded-md bg-zinc-900 px-3 py-1.5 font-medium text-white hover:bg-zinc-700">
                Subscribe to updates
              </a>
            )}
            {page.supportUrl && (
              <a href={page.supportUrl} rel="noopener noreferrer" target="_blank" className="text-zinc-600 underline-offset-2 hover:underline">
                Contact support
              </a>
            )}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-3xl space-y-8 px-5 py-8">{children}</main>
      <footer className="mx-auto max-w-3xl px-5 pb-10 text-xs text-zinc-500">
        <Link href={`/status/${page.slug}/history`} className="underline-offset-2 hover:underline">
          Incident history
        </Link>
        <span className="mx-2">·</span>
        Powered by Fireline
      </footer>
    </div>
  );
}

export function UptimeBars({ days, uptimePercent }: { days: PublicStatusDay[]; uptimePercent: number }) {
  return (
    <div>
      <div className="flex h-8 gap-[2px]" role="img" aria-label={`${uptimePercent}% uptime over the last ${days.length} days`}>
        {days.map((d) => (
          <span
            key={d.date}
            title={`${d.date}: ${d.status === "operational" ? "No incidents" : PUBLIC_SERVICE_STATUS_LABEL[d.status]}`}
            className={`flex-1 rounded-[2px] ${STATUS_COLOR[d.status].bar} ${d.status === "operational" ? "opacity-70" : ""}`}
          />
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-zinc-500">
        <span>{days.length} days ago</span>
        <span>{uptimePercent}% uptime</span>
        <span>Today</span>
      </div>
    </div>
  );
}

const IMPACT_BORDER: Record<PublicStatusPost["impact"], string> = {
  degraded_performance: "border-l-amber-400",
  partial_outage: "border-l-orange-500",
  major_outage: "border-l-red-600",
  under_maintenance: "border-l-sky-500",
};

// One public incident or maintenance window with its updates.
export function PostCard({ post, slug, link = true, limit }: { post: PublicStatusPost; slug: string; link?: boolean; limit?: number }) {
  const updates = limit ? post.updates.slice(0, limit) : post.updates;
  const title = link ? (
    <Link href={`/status/${slug}/incidents/${post.id}`} className="hover:underline">
      {post.title}
    </Link>
  ) : (
    post.title
  );
  return (
    <article className={`rounded-lg border border-l-4 border-zinc-200 bg-white p-5 shadow-sm ${IMPACT_BORDER[post.impact]}`}>
      <h3 className="text-base font-semibold">{title}</h3>
      <p className="mt-1 text-xs text-zinc-500">
        {post.kind === "maintenance" && post.scheduledStart && post.scheduledEnd
          ? `Scheduled ${utc(post.scheduledStart)} – ${utc(post.scheduledEnd)}`
          : `${PUBLIC_SERVICE_STATUS_LABEL[post.impact]} · started ${utc(post.startedAt)}`}
        {post.affectedServices.length > 0 && ` · Affects ${post.affectedServices.join(", ")}`}
      </p>
      <ol className="mt-4 space-y-3">
        {updates.map((u, i) => (
          <li key={`${u.createdAt}-${i}`} className="text-sm">
            <p>
              <strong className="font-semibold">{PUBLIC_POST_STATUS_LABEL[u.status]}</strong>
              <span className="text-zinc-400"> — </span>
              <span className="whitespace-pre-wrap text-zinc-700">{u.message}</span>
            </p>
            <p className="mt-0.5 text-xs text-zinc-500">{utc(u.createdAt)}</p>
          </li>
        ))}
      </ol>
      {limit && post.updates.length > limit && (
        <Link href={`/status/${slug}/incidents/${post.id}`} className="mt-3 inline-block text-xs text-zinc-600 underline-offset-2 hover:underline">
          {post.updates.length - limit} earlier update{post.updates.length - limit === 1 ? "" : "s"}
        </Link>
      )}
    </article>
  );
}
