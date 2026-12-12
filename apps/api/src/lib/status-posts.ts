import type { PoolClient } from "@irp/database";
import type { PublicImpact, PublicPostStatus, PublicStatusPost } from "@irp/shared";

type Db = Pick<PoolClient, "query">;

// Status page posts (public incidents and maintenance windows) with their
// affected services and updates, read once and mapped two ways:
//   toPublicPost  — the whitelist the public API returns
//   toAdminPost   — the console's view, which also names authors and the
//                   linked internal incident
// Keeping the public mapper an explicit list of fields means a column added
// later can't leak by accident.

export type PostRow = {
  id: number;
  public_id: string;
  status_page_id: number;
  kind: "incident" | "maintenance";
  incident_id: number | null;
  incident_number: number | null;
  title: string;
  impact: PublicImpact | "under_maintenance";
  status: PublicPostStatus;
  scheduled_start: Date | null;
  scheduled_end: Date | null;
  started_at: Date;
  resolved_at: Date | null;
  created_at: Date;
  affected: { id: number; name: string }[];
  updates: { id: number; status: PublicPostStatus; message: string; created_at: string; author: string | null; notified: boolean }[];
};

// `where` is a fixed SQL fragment from the callers below, never user input;
// values go through `params` ($1 is always the page id).
export async function loadPosts(db: Db, where: string, params: unknown[], limit = 200): Promise<PostRow[]> {
  const { rows } = await db.query<PostRow>(
    `SELECT i.id, i.public_id, i.status_page_id, i.kind, i.incident_id, inc.number AS incident_number, i.title, i.impact, i.status,
            i.scheduled_start, i.scheduled_end, i.started_at, i.resolved_at, i.created_at,
            COALESCE((SELECT json_agg(json_build_object('id', sps.id, 'name', sps.display_name) ORDER BY sps.position, sps.id)
                      FROM status_page_incident_services x JOIN status_page_services sps ON sps.id = x.status_page_service_id
                      WHERE x.status_page_incident_id = i.id), '[]') AS affected,
            COALESCE((SELECT json_agg(json_build_object('id', u.id, 'status', u.status, 'message', u.message, 'created_at', u.created_at,
                                                        'author', usr.name, 'notified', u.notified)
                                      ORDER BY u.created_at DESC, u.id DESC)
                      FROM status_page_updates u LEFT JOIN users usr ON usr.id = u.created_by
                      WHERE u.status_page_incident_id = i.id), '[]') AS updates
     FROM status_page_incidents i
     LEFT JOIN incidents inc ON inc.id = i.incident_id
     WHERE i.status_page_id = $1 AND (${where})
     ORDER BY COALESCE(i.scheduled_start, i.started_at) DESC, i.id DESC
     LIMIT ${Number(limit)}`,
    params
  );
  return rows;
}

const iso = (d: Date | string | null) => (d === null ? null : new Date(d).toISOString());

export function toPublicPost(p: PostRow): PublicStatusPost {
  return {
    id: p.public_id,
    kind: p.kind,
    title: p.title,
    impact: p.impact,
    status: p.status,
    startedAt: iso(p.started_at)!,
    resolvedAt: iso(p.resolved_at),
    scheduledStart: iso(p.scheduled_start),
    scheduledEnd: iso(p.scheduled_end),
    affectedServices: p.affected.map((s) => s.name),
    updates: p.updates.map((u) => ({ status: u.status, message: u.message, createdAt: iso(u.created_at)! })),
  };
}

export function toAdminPost(p: PostRow) {
  return {
    ...toPublicPost(p),
    incidentNumber: p.incident_number,
    affected: p.affected,
    updates: p.updates.map((u) => ({ id: u.id, status: u.status, message: u.message, createdAt: iso(u.created_at)!, author: u.author, notified: u.notified })),
  };
}
