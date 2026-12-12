import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import type { PublicStatusDay, PublicStatusPage, PublicStatusPost } from "@irp/shared";
import { PageShell, PostCard, UptimeBars } from "@/components/status/status-ui";
import { fetchPublicStatus } from "@/lib/public-status";

// Past incidents and maintenance, by month, 90 days at a time.
export const dynamic = "force-dynamic";

type History = {
  page: PublicStatusPage["page"];
  services: { name: string; days: PublicStatusDay[]; uptimePercent: number }[];
  months: { month: string; incidents: PublicStatusPost[] }[];
  nextBefore: string | null;
};

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ before?: string }> };

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const data = await fetchPublicStatus<History>(`${(await params).slug}/history`).catch(() => null);
  return { title: data ? `History · ${data.page.name} Status` : "Not found" };
}

const monthName = (month: string) =>
  new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

export default async function HistoryPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { before } = await searchParams;
  const query = before && !Number.isNaN(Date.parse(before)) ? `?before=${encodeURIComponent(before)}` : "";
  const data = await fetchPublicStatus<History>(`${slug}/history${query}`);
  if (!data) notFound();
  return (
    <PageShell page={data.page}>
      <h1 className="text-2xl font-semibold tracking-tight">Incident history</h1>

      {!query && data.services.length > 0 && (
        <section className="space-y-4 rounded-lg border border-zinc-200 bg-white p-5 shadow-sm">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500">Last 90 days</h2>
          {data.services.map((s) => (
            <div key={s.name}>
              <p className="mb-1 text-sm font-medium">{s.name}</p>
              <UptimeBars days={s.days} uptimePercent={s.uptimePercent} />
            </div>
          ))}
        </section>
      )}

      {data.months.length === 0 ? (
        <p className="text-sm text-zinc-500">No incidents or maintenance in this period.</p>
      ) : (
        data.months.map(({ month, incidents }) => (
          <section key={month} className="space-y-3">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-zinc-500">{monthName(month)}</h2>
            {incidents.map((post) => (
              <PostCard key={post.id} post={post} slug={data.page.slug} limit={1} />
            ))}
          </section>
        ))
      )}

      <nav className="flex justify-between text-sm">
        {query ? (
          <Link href={`/status/${data.page.slug}/history`} className="underline-offset-2 hover:underline">
            ← Most recent
          </Link>
        ) : (
          <span />
        )}
        {data.nextBefore && (
          <Link href={`/status/${data.page.slug}/history?before=${encodeURIComponent(data.nextBefore)}`} className="underline-offset-2 hover:underline">
            Older →
          </Link>
        )}
      </nav>
    </PageShell>
  );
}
