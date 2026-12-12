import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PUBLIC_POST_STATUS_LABEL, type PublicStatusPage, type PublicStatusPost } from "@irp/shared";
import { AutoRefresh } from "@/components/status/status-client";
import { PageShell, PostCard, utc } from "@/components/status/status-ui";
import { fetchPublicStatus } from "@/lib/public-status";

// One public incident or maintenance window with every update.
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ slug: string; id: string }> };

async function load(slug: string, id: string) {
  const [state, post] = await Promise.all([
    fetchPublicStatus<PublicStatusPage>(slug),
    fetchPublicStatus<{ incident: PublicStatusPost }>(`${slug}/incidents/${encodeURIComponent(id)}`),
  ]);
  return state && post ? { page: state.page, post: post.incident } : null;
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, id } = await params;
  const data = await load(slug, id).catch(() => null);
  return { title: data ? `${data.post.title} · ${data.page.name} Status` : "Not found" };
}

export default async function PublicIncidentPage({ params }: Props) {
  const { slug, id } = await params;
  const data = await load(slug, id);
  if (!data) notFound();
  const { page, post } = data;
  return (
    <PageShell page={page}>
      <AutoRefresh />
      <p className="text-sm text-zinc-500">
        <Link href={`/status/${page.slug}`} className="hover:underline">
          {page.name}
        </Link>{" "}
        / {post.kind === "maintenance" ? "Maintenance" : "Incident"}
      </p>
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{post.title}</h1>
        <p className="mt-1 text-sm text-zinc-600">
          {PUBLIC_POST_STATUS_LABEL[post.status]}
          {post.resolvedAt ? ` · closed ${utc(post.resolvedAt)}` : ""}
        </p>
      </div>
      <PostCard post={post} slug={page.slug} link={false} />
    </PageShell>
  );
}
