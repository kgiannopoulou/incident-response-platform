import { notFound } from "next/navigation";
import type { PublicStatusPage } from "@irp/shared";
import { TokenAction } from "@/components/status/status-client";
import { PageShell } from "@/components/status/status-ui";
import { fetchPublicStatus } from "@/lib/public-status";

export const dynamic = "force-dynamic";
export const metadata = { title: "Confirm your subscription", robots: { index: false } };

type Props = { params: Promise<{ slug: string }>; searchParams: Promise<{ token?: string }> };

export default async function ConfirmPage({ params, searchParams }: Props) {
  const { slug } = await params;
  const { token } = await searchParams;
  const data = await fetchPublicStatus<PublicStatusPage>(slug);
  if (!data) notFound();
  return (
    <PageShell page={data.page}>
      <section className="space-y-4 rounded-lg border border-zinc-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold">Confirm your subscription</h1>
        <p className="text-sm text-zinc-600">
          Confirm that you want to receive status updates from {data.page.name}.
        </p>
        <TokenAction slug={data.page.slug} token={typeof token === "string" ? token : null} action="confirm" label="Confirm subscription" />
      </section>
    </PageShell>
  );
}
