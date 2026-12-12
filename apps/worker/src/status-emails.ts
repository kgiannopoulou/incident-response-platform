import { postStatusUpdate, withTransaction } from "@irp/database";
import {
  maintenanceTransition,
  PUBLIC_UPDATE_TEMPLATES,
  renderSubscriberConfirmEmail,
  renderSubscriberUpdateEmail,
  statusPageUrl,
  SUBSCRIBER_CONFIRM_PURPOSE,
  SUBSCRIBER_CONFIRM_TTL_SECONDS,
  SUBSCRIBER_UNSUBSCRIBE_PURPOSE,
  SUBSCRIBER_UNSUBSCRIBE_TTL_SECONDS,
  statusEmailJobOptions,
  STATUS_EMAIL_JOB,
  type MaintenanceStatus,
  type PublicPostStatus,
} from "@irp/shared";
import { signToken } from "@irp/shared/crypto";
import { publish, type WorkerContext } from "./context";
import { claimLease } from "./delivery";

// Status page subscriber emails (status_page_emails outbox rows), sent on
// the notifications queue with the same rules as pages: only 'queued' rows
// are sent, a lease stops two workers sending the same row, failures are
// retried with backoff and dead-lettered after the last attempt, and the
// sweeper re-drives rows whose job was lost.
//
// Rows are re-checked at send time: an address that unsubscribed, or a page
// that was unpublished or stopped taking subscriptions since the row was
// saved, gets nothing (status 'skipped').
export async function deliverStatusEmail(ctx: WorkerContext, emailId: number, isFinalAttempt = true) {
  const { rows } = await ctx.pool.query<{
    id: number;
    kind: "confirm" | "update";
    status: string;
    organization_id: number;
    subscriber_id: number;
    email: string;
    confirmed_at: Date | null;
    unsubscribed_at: Date | null;
    page_id: number;
    page_name: string;
    slug: string;
    published: boolean;
    subscriptions_enabled: boolean;
    update_status: PublicPostStatus | null;
    update_message: string | null;
    update_created_at: Date | null;
    post_public_id: string | null;
    post_kind: "incident" | "maintenance" | null;
    post_title: string | null;
    scheduled_start: Date | null;
    scheduled_end: Date | null;
    affected: string[] | null;
  }>(
    `SELECT e.id, e.kind, e.status, e.organization_id, s.id AS subscriber_id, s.email, s.confirmed_at, s.unsubscribed_at,
            p.id AS page_id, p.name AS page_name, p.slug, p.published, p.subscriptions_enabled,
            u.status AS update_status, u.message AS update_message, u.created_at AS update_created_at,
            i.public_id AS post_public_id, i.kind AS post_kind, i.title AS post_title, i.scheduled_start, i.scheduled_end,
            (SELECT array_agg(sps.display_name ORDER BY sps.position, sps.id)
             FROM status_page_incident_services x JOIN status_page_services sps ON sps.id = x.status_page_service_id
             WHERE x.status_page_incident_id = i.id) AS affected
     FROM status_page_emails e
     JOIN status_page_subscribers s ON s.id = e.subscriber_id
     JOIN status_pages p ON p.id = s.status_page_id
     LEFT JOIN status_page_updates u ON u.id = e.status_page_update_id
     LEFT JOIN status_page_incidents i ON i.id = u.status_page_incident_id
     WHERE e.id = $1`,
    [emailId]
  );
  const row = rows[0];
  if (!row || row.status !== "queued") return "skipped" as const;

  // Updates go to confirmed, still-subscribed addresses. A confirmation is
  // pointless for an address that is already active, but needed again after
  // an unsubscribe (subscribing again).
  const active = row.confirmed_at !== null && row.unsubscribed_at === null;
  const unwanted = !row.published || !row.subscriptions_enabled || (row.kind === "update" ? !active : active);
  if (unwanted) {
    await ctx.pool.query(`UPDATE status_page_emails SET status = 'skipped', delivering_until = NULL WHERE id = $1 AND status = 'queued'`, [emailId]);
    return "skipped" as const;
  }
  if (!ctx.tokenSecret) {
    // Links in these emails are signed; without the secret they can't be made.
    return fail(ctx, emailId, new Error("JWT_SECRET is not set in the worker; subscriber emails can't be signed"), isFinalAttempt);
  }
  if (!(await claimLease(ctx, "status_page_emails", emailId))) return "skipped" as const;

  const pageUrl = statusPageUrl(ctx.webOrigin, row.slug);
  const claims = { s: row.subscriber_id, p: row.page_id };
  const message =
    row.kind === "confirm"
      ? renderSubscriberConfirmEmail({
          pageName: row.page_name,
          pageUrl,
          confirmUrl: `${pageUrl}/confirm?token=${encodeURIComponent(
            signToken(ctx.tokenSecret, SUBSCRIBER_CONFIRM_PURPOSE, { ...claims, iat: Date.now() }, SUBSCRIBER_CONFIRM_TTL_SECONDS)
          )}`,
        })
      : null;
  const unsubscribeUrl = `${pageUrl}/unsubscribe?token=${encodeURIComponent(
    signToken(ctx.tokenSecret, SUBSCRIBER_UNSUBSCRIBE_PURPOSE, claims, SUBSCRIBER_UNSUBSCRIBE_TTL_SECONDS)
  )}`;
  const content =
    message ??
    renderSubscriberUpdateEmail({
      pageName: row.page_name,
      pageUrl,
      postUrl: `${pageUrl}/incidents/${row.post_public_id}`,
      unsubscribeUrl,
      post: {
        kind: row.post_kind!,
        title: row.post_title!,
        scheduledStart: row.scheduled_start,
        scheduledEnd: row.scheduled_end,
        affectedServices: row.affected ?? [],
      },
      update: { status: row.update_status!, message: row.update_message!, createdAt: row.update_created_at! },
    });

  let messageId: string | null;
  try {
    ({ messageId } = await ctx.email({
      to: { name: "", email: row.email },
      ...content,
      messageId: `<status-email-${emailId}@fireline.local>`,
      listUnsubscribe: row.kind === "update" ? unsubscribeUrl : undefined,
    }));
  } catch (err) {
    return fail(ctx, emailId, err as Error, isFinalAttempt);
  }
  await ctx.pool.query(
    `UPDATE status_page_emails SET status = 'sent', sent_at = now(), attempts = attempts + 1, last_error = NULL,
            delivering_until = NULL, provider_message_id = $2
     WHERE id = $1 AND status = 'queued'`,
    [emailId, messageId]
  );
  return "sent" as const;
}

async function fail(ctx: WorkerContext, emailId: number, err: Error, isFinalAttempt: boolean): Promise<never> {
  await ctx.pool.query(
    `UPDATE status_page_emails SET attempts = attempts + 1, last_error = $2, delivering_until = NULL,
            status = CASE WHEN $3 THEN 'failed' ELSE status END
     WHERE id = $1`,
    [emailId, err.message.slice(0, 500), isFinalAttempt]
  );
  throw err;
}

// Starts and completes published maintenance windows on schedule: posts an
// automatic update ("Scheduled maintenance is now in progress", "... has
// been completed") and emails subscribers, exactly once per transition (the
// row lock and the re-check make parallel sweeps harmless).
export async function advanceMaintenance(ctx: WorkerContext, now = new Date()) {
  const { rows: due } = await ctx.pool.query<{ id: number }>(
    `SELECT id FROM status_page_incidents
     WHERE kind = 'maintenance' AND status IN ('scheduled', 'in_progress')
       AND (scheduled_end <= $1 OR (status = 'scheduled' AND scheduled_start <= $1))
     ORDER BY scheduled_start LIMIT 100`,
    [now]
  );
  let advanced = 0;
  for (const { id } of due) {
    const result = await withTransaction(ctx.pool, async (db) => {
      const { rows } = await db.query<{ status: MaintenanceStatus; scheduled_start: Date; scheduled_end: Date; organization_id: number; status_page_id: number }>(
        `SELECT status, scheduled_start, scheduled_end, organization_id, status_page_id FROM status_page_incidents WHERE id = $1 FOR UPDATE`,
        [id]
      );
      const m = rows[0];
      if (!m) return null;
      const next = maintenanceTransition({ status: m.status, scheduledStart: m.scheduled_start, scheduledEnd: m.scheduled_end }, now);
      if (!next) return null;
      const { emailIds } = await postStatusUpdate(db, { postId: id, status: next, message: PUBLIC_UPDATE_TEMPLATES[next], actorId: null, notify: true });
      return { emailIds, organizationId: m.organization_id, statusPageId: m.status_page_id };
    });
    if (!result) continue;
    advanced++;
    for (const emailId of result.emailIds) {
      await ctx.notificationsQueue.add(STATUS_EMAIL_JOB, { statusEmailId: emailId }, statusEmailJobOptions(emailId)).catch(() => null);
    }
    await publish(ctx, result.organizationId, { type: "status_page.updated", statusPageId: result.statusPageId });
  }
  return advanced;
}
