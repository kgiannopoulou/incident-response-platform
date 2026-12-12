import type pg from "pg";
import { isFinalPostStatus, type PublicImpact, type PublicPostStatus } from "@irp/shared";

type Db = Pick<pg.PoolClient, "query">;

// Status page writes shared by the API (people posting updates) and the
// worker (maintenance windows starting and ending on schedule). Like
// queueWebhookEvent(), they run inside the caller's transaction and return
// the ids of the subscriber emails they saved; the caller enqueues delivery
// after COMMIT and the worker's sweeper re-drives any that were lost.

// Saves one 'update' email per confirmed, still-subscribed subscriber of the
// post's page, if the page is published and takes subscriptions. Idempotent
// per (subscriber, update).
export async function queueStatusUpdateEmails(db: Db, updateId: number) {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO status_page_emails (organization_id, subscriber_id, kind, status_page_update_id)
     SELECT p.organization_id, s.id, 'update', u.id
     FROM status_page_updates u
     JOIN status_page_incidents i ON i.id = u.status_page_incident_id
     JOIN status_pages p ON p.id = i.status_page_id
     JOIN status_page_subscribers s ON s.status_page_id = p.id
     WHERE u.id = $1 AND p.published AND p.subscriptions_enabled
       AND s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL
     ON CONFLICT (subscriber_id, status_page_update_id) WHERE status_page_update_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [updateId]
  );
  if (rows.length) await db.query(`UPDATE status_page_updates SET notified = true WHERE id = $1`, [updateId]);
  return rows.map((r) => r.id);
}

// Appends an update to a post and moves the post to the update's status.
// A final status (resolved / completed / cancelled) stamps resolved_at;
// going back to an open status (a relapse) clears it.
export async function postStatusUpdate(
  db: Db,
  input: { postId: number; status: PublicPostStatus; message: string; impact?: PublicImpact; actorId: number | null; notify: boolean }
) {
  const final = isFinalPostStatus(input.status);
  await db.query(
    `UPDATE status_page_incidents SET status = $2, impact = COALESCE($3, impact), updated_at = now(),
            resolved_at = CASE WHEN $4 THEN COALESCE(resolved_at, now()) ELSE NULL END
     WHERE id = $1`,
    [input.postId, input.status, input.impact ?? null, final]
  );
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO status_page_updates (status_page_incident_id, status, message, created_by)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [input.postId, input.status, input.message, input.actorId]
  );
  const updateId = rows[0].id;
  const emailIds = input.notify ? await queueStatusUpdateEmails(db, updateId) : [];
  return { updateId, emailIds };
}
