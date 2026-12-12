"use client";

import Link from "next/link";
import { useState } from "react";
import { IncidentComposer, PostStatusBadge, UpdateComposer, type AdminPost, type PageService } from "@/components/status/composer";
import { Card, ErrorState, Loading } from "@/components/ui";
import { timeAgo } from "@/lib/format";
import { useApi } from "@/lib/use-api";

// On the incident page: what customers have been told about this incident,
// on which status page, and the forms to publish it or post the next
// update. Publishing is always a deliberate step — nothing about an
// incident appears publicly until someone writes the public version here.

type ForIncident = {
  incidentServiceId: number | null;
  statusPages: { id: number; slug: string; name: string; published: boolean; services: (PageService & { serviceId: number })[] }[];
  posts: (AdminPost & { statusPageId: number })[];
};

export function StatusPageCard({ number, canAct }: { number: number; canAct: boolean }) {
  const data = useApi<ForIncident>(`/status-pages/for-incident/${number}`, (e) => e.type === "status_page.updated");
  const [publishing, setPublishing] = useState<number | null>(null);
  const [updating, setUpdating] = useState<string | null>(null);

  if (data.error) {
    return (
      <Card title="Status page">
        <ErrorState message={data.error} onRetry={data.reload} />
      </Card>
    );
  }
  if (!data.data) {
    return (
      <Card title="Status page">
        <Loading />
      </Card>
    );
  }
  const { statusPages, posts, incidentServiceId } = data.data;
  const unpublishedOn = statusPages.filter((p) => !posts.some((post) => post.statusPageId === p.id));

  return (
    <Card title="Status page">
      {statusPages.length === 0 ? (
        <p className="text-sm text-zinc-500">
          No status page yet.{" "}
          <Link href="/status-pages" className="underline">
            Status pages
          </Link>{" "}
          are created by admins.
        </p>
      ) : (
        <div className="space-y-3 text-sm">
          {posts.length === 0 && <p className="text-zinc-500">Not published. Customers see at most a service state{statusPages.some((p) => p.published) ? "" : " (no page is public yet)"}.</p>}
          {posts.map((post) => {
            const page = statusPages.find((p) => p.id === post.statusPageId)!;
            return (
              <div key={post.id} className="space-y-1">
                <p className="flex flex-wrap items-center gap-2">
                  <PostStatusBadge status={post.status} />
                  <span className="text-zinc-200">{post.title}</span>
                </p>
                <p className="text-xs text-zinc-500">
                  on{" "}
                  <a href={`/status/${page.slug}/incidents/${post.id}`} target="_blank" rel="noopener" className="underline">
                    {page.name}
                  </a>
                  {post.updates[0] && ` · last update ${timeAgo(post.updates[0].createdAt)}`}
                </p>
                {canAct &&
                  (updating === post.id ? (
                    <UpdateComposer
                      pageId={page.id}
                      post={post}
                      onCancel={() => setUpdating(null)}
                      onDone={() => {
                        setUpdating(null);
                        data.reload();
                      }}
                    />
                  ) : (
                    <button className="text-xs text-zinc-200 underline" onClick={() => setUpdating(post.id)}>
                      Post public update
                    </button>
                  ))}
              </div>
            );
          })}
          {canAct &&
            unpublishedOn.map((page) =>
              publishing === page.id ? (
                <IncidentComposer
                  key={page.id}
                  pageId={page.id}
                  services={page.services}
                  incidentNumber={number}
                  defaultServiceIds={page.services.filter((s) => s.serviceId === incidentServiceId).map((s) => s.id)}
                  onCancel={() => setPublishing(null)}
                  onDone={() => {
                    setPublishing(null);
                    data.reload();
                  }}
                />
              ) : (
                <button key={page.id} className="block text-xs text-zinc-200 underline" onClick={() => setPublishing(page.id)}>
                  Publish on {page.name}
                  {page.published ? "" : " (draft page)"}
                </button>
              )
            )}
        </div>
      )}
    </Card>
  );
}
