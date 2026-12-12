import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PUBLIC_SERVICE_STATUS_LABEL, type PublicStatusPage } from "@irp/shared";
import { AutoRefresh, SubscribeForm } from "@/components/status/status-client";
import { PageShell, PostCard, STATUS_COLOR, StatusDot, UptimeBars, utc } from "@/components/status/status-ui";
import { fetchPublicStatus } from "@/lib/public-status";

// The public status page: /status/<slug>. No login, no console code — only
// what the public API returns, which is only what someone published.
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ slug: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const data = await fetchPublicStatus<PublicStatusPage>((await params).slug).catch(() => null);
  if (!data) return { title: "Status page not found" };
  return { title: `${data.page.name} · Status`, description: data.page.description || `Current status of ${data.page.name}` };
}

export default async function StatusPage({ params }: Props) {
  const { slug } = await params;
  const data = await fetchPublicStatus<PublicStatusPage>(slug);
  if (!data) notFound();
  const { page, status, services, activeIncidents, maintenance } = data;

  return (
    <PageShell page={page}>
      <AutoRefresh />
      {page.description && <p className="text-zinc-600">{page.description}</p>}

      <section className={`rounded-lg px-5 py-4 text-white shadow-sm ${STATUS_COLOR[status.indicator].banner}`}>
        <p className="text-lg font-semibold">{status.description}</p>
        <p className="text-xs text-white/80">Updated {utc(data.generatedAt)}</p>
      </section>

      {activeIncidents.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500">Active incidents</h2>
          {activeIncidents.map((post) => (
            <PostCard key={post.id} post={post} slug={page.slug} limit={3} />
          ))}
        </section>
      )}

      {maintenance.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500">Maintenance</h2>
          {maintenance.map((post) => (
            <PostCard key={post.id} post={post} slug={page.slug} limit={2} />
          ))}
        </section>
      )}

      <section className="rounded-lg border border-zinc-200 bg-white shadow-sm">
        <h2 className="border-b border-zinc-200 px-5 py-3 text-sm font-semibold uppercase tracking-wide text-zinc-500">Services</h2>
        {services.length === 0 ? (
          <p className="px-5 py-6 text-sm text-zinc-500">No services are listed on this page yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-100">
            {services.map((s) => (
              <li key={s.name} className="space-y-3 px-5 py-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <p className="font-medium">{s.name}</p>
                    {s.description && <p className="text-xs text-zinc-500">{s.description}</p>}
                  </div>
                  <span className={`flex items-center gap-2 text-sm font-medium ${STATUS_COLOR[s.status].text}`}>
                    <StatusDot status={s.status} />
                    {PUBLIC_SERVICE_STATUS_LABEL[s.status]}
                  </span>
                </div>
                <UptimeBars days={s.days} uptimePercent={s.uptimePercent} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {page.subscriptionsEnabled && <SubscribeForm slug={page.slug} pageName={page.name} />}
    </PageShell>
  );
}
