import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { postStatusUpdate } from "@irp/database";
import { resetFixtures, setupTestDatabase, type Fixtures } from "@irp/database/testing";
import { newStatusPagePostId, QUEUES, SUBSCRIBER_CONFIRM_PURPOSE, SUBSCRIBER_UNSUBSCRIBE_PURPOSE, type MaintenanceStatus } from "@irp/shared";
import { verifyToken } from "@irp/shared/crypto";
import type { Job } from "bullmq";
import type { Pool } from "pg";
import { rulesDrafter } from "../src/ai-drafter";
import type { EmailMessage, WorkerContext } from "../src/context";
import { deadLetter } from "../src/dead-letter";
import { rulesInvestigator } from "../src/investigator/investigators";
import { advanceMaintenance, deliverStatusEmail } from "../src/status-emails";
import { sweep } from "../src/sweeper";

// Status page subscriber emails (confirmation and updates) and maintenance
// windows that start and end on schedule.

let pool: Pool;
let ctx: WorkerContext;
let fx: Fixtures;
let sent: EmailMessage[] = [];
let smtp: () => Promise<{ messageId: string | null }> = async () => ({ messageId: "smtp-1" });

beforeAll(async () => {
  pool = await setupTestDatabase();
  const url = new URL(process.env.REDIS_URL ?? "redis://localhost:6380");
  url.pathname = "/2";
  const connection = { url: url.toString() };
  ctx = {
    pool,
    redis: new Redis(url.toString(), { maxRetriesPerRequest: null }),
    notificationsQueue: new Queue(QUEUES.notifications, { connection }),
    escalationsQueue: new Queue(QUEUES.escalations, { connection }),
    webhooksQueue: new Queue(QUEUES.webhooks, { connection }),
    deadLetterQueue: new Queue(QUEUES.deadLetter, { connection }),
    aiDraftsQueue: new Queue(QUEUES.aiDrafts, { connection }),
    investigationsQueue: new Queue(QUEUES.investigations, { connection }),
    chatQueue: new Queue(QUEUES.chat, { connection }),
    drafter: rulesDrafter,
    investigator: rulesInvestigator,
    email: async (message) => {
      sent.push(message);
      return smtp();
    },
    webOrigin: "https://fireline.test",
    tokenSecret: "worker-test-secret",
    blockPrivateWebhookTargets: false,
  };
});
afterAll(async () => {
  await Promise.all(
    [ctx.notificationsQueue, ctx.escalationsQueue, ctx.webhooksQueue, ctx.deadLetterQueue, ctx.aiDraftsQueue, ctx.investigationsQueue, ctx.chatQueue].map((q) => q.close())
  );
  await ctx.redis.quit();
  await pool.end();
});
beforeEach(async () => {
  fx = await resetFixtures(pool);
  await ctx.redis.flushdb();
  sent = [];
  smtp = async () => ({ messageId: "smtp-1" });
});

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0] as T;

// A published page "acme" with Checkout API shown as "Payments", and one
// confirmed subscriber.
async function world() {
  const page = await one<{ id: number }>(
    `INSERT INTO status_pages (organization_id, slug, name, published) VALUES ($1, 'acme', 'Acme Status', true) RETURNING id`,
    [fx.orgs.acme]
  );
  const service = await one<{ id: number }>(
    `INSERT INTO status_page_services (status_page_id, service_id, display_name) VALUES ($1, $2, 'Payments') RETURNING id`,
    [page.id, fx.services.checkout]
  );
  const subscriber = await one<{ id: number }>(
    `INSERT INTO status_page_subscribers (status_page_id, email, confirmed_at) VALUES ($1, 'ana@example.com', now()) RETURNING id`,
    [page.id]
  );
  return { pageId: page.id, serviceId: service.id, subscriberId: subscriber.id };
}

async function post(pageId: number, serviceId: number, kind: "incident" | "maintenance" = "incident", window?: { start: Date; end: Date; status?: MaintenanceStatus }) {
  const row = await one<{ id: number; public_id: string }>(
    `INSERT INTO status_page_incidents (public_id, status_page_id, organization_id, kind, title, impact, status, scheduled_start, scheduled_end)
     VALUES ($1, $2, $3, $4, 'Payments degraded', $5, $6, $7, $8) RETURNING id, public_id`,
    [
      newStatusPagePostId(),
      pageId,
      fx.orgs.acme,
      kind,
      kind === "incident" ? "partial_outage" : "under_maintenance",
      kind === "incident" ? "investigating" : (window?.status ?? "scheduled"),
      window?.start ?? null,
      window?.end ?? null,
    ]
  );
  await pool.query(`INSERT INTO status_page_incident_services VALUES ($1, $2)`, [row.id, serviceId]);
  return row;
}

const emailRows = async () =>
  (await pool.query(`SELECT id, kind, status, attempts, last_error, provider_message_id FROM status_page_emails ORDER BY id`)).rows;

describe("subscriber emails", () => {
  it("sends a confirmation email with a signed link, once", async () => {
    const { pageId } = await world();
    const pending = await one<{ id: number }>(`INSERT INTO status_page_subscribers (status_page_id, email) VALUES ($1, 'new@example.com') RETURNING id`, [pageId]);
    const email = await one<{ id: number }>(`INSERT INTO status_page_emails (organization_id, subscriber_id, kind) VALUES ($1, $2, 'confirm') RETURNING id`, [
      fx.orgs.acme,
      pending.id,
    ]);
    expect(await deliverStatusEmail(ctx, email.id)).toBe("sent");
    expect(await deliverStatusEmail(ctx, email.id)).toBe("skipped");
    expect(sent).toHaveLength(1);
    expect(sent[0].to.email).toBe("new@example.com");
    expect(sent[0].subject).toBe("Confirm your subscription to Acme Status status updates");
    const link = /https:\/\/fireline\.test\/status\/acme\/confirm\?token=([^\s"]+)/.exec(sent[0].text);
    expect(link).not.toBeNull();
    const claims = verifyToken<{ s: number; p: number }>("worker-test-secret", SUBSCRIBER_CONFIRM_PURPOSE, decodeURIComponent(link![1]));
    expect(claims).toMatchObject({ s: pending.id, p: pageId });
    expect((await emailRows())[0]).toMatchObject({ status: "sent", attempts: 1, provider_message_id: "smtp-1" });
  });

  it("sends a new confirmation to someone subscribing again after unsubscribing, but not to active subscribers", async () => {
    const { subscriberId } = await world();
    const confirm = async () =>
      (await one<{ id: number }>(`INSERT INTO status_page_emails (organization_id, subscriber_id, kind) VALUES ($1, $2, 'confirm') RETURNING id`, [fx.orgs.acme, subscriberId])).id;
    // Still subscribed: nothing to confirm.
    expect(await deliverStatusEmail(ctx, await confirm())).toBe("skipped");
    await pool.query(`UPDATE status_page_subscribers SET unsubscribed_at = now() WHERE id = $1`, [subscriberId]);
    expect(await deliverStatusEmail(ctx, await confirm())).toBe("sent");
    expect(sent.map((m) => m.to.email)).toEqual(["ana@example.com"]);
  });

  it("sends updates with the published text, affected services and an unsubscribe link — nothing internal", async () => {
    const { pageId, serviceId, subscriberId } = await world();
    const { rows: incident } = await pool.query(
      `INSERT INTO incidents (organization_id, number, service_id, title, severity) VALUES ($1, 1, $2, 'SECRET internal title', 'sev1') RETURNING id`,
      [fx.orgs.acme, fx.services.checkout]
    );
    const p = await post(pageId, serviceId);
    await pool.query(`UPDATE status_page_incidents SET incident_id = $2 WHERE id = $1`, [p.id, incident[0].id]);
    const { emailIds } = await postStatusUpdate(pool, { postId: p.id, status: "identified", message: "A bad deploy <b>rolled back</b>.", actorId: fx.users.sam, notify: true });
    expect(emailIds).toHaveLength(1);
    expect(await deliverStatusEmail(ctx, emailIds[0])).toBe("sent");
    const [message] = sent;
    expect(message.subject).toBe("[Acme Status] Incident identified: Payments degraded");
    expect(message.text).toContain("A bad deploy <b>rolled back</b>.");
    expect(message.text).toContain("Affected: Payments");
    expect(message.text).toContain(`https://fireline.test/status/acme/incidents/${p.public_id}`);
    // HTML is escaped.
    expect(message.html).toContain("A bad deploy &lt;b&gt;rolled back&lt;/b&gt;.");
    const unsubscribe = new URL(message.listUnsubscribe!);
    expect(unsubscribe.pathname).toBe("/status/acme/unsubscribe");
    expect(verifyToken("worker-test-secret", SUBSCRIBER_UNSUBSCRIBE_PURPOSE, unsubscribe.searchParams.get("token")!)).toMatchObject({ s: subscriberId, p: pageId });
    for (const leak of ["SECRET", "Sam", "Checkout API", "INC-1", "sev1"]) {
      expect(message.text + message.html + message.subject).not.toContain(leak);
    }
  });

  it("skips emails whose subscriber left, or whose page was unpublished, since they were queued", async () => {
    const { pageId, serviceId, subscriberId } = await world();
    const p = await post(pageId, serviceId);
    const first = await postStatusUpdate(pool, { postId: p.id, status: "identified", message: "x", actorId: null, notify: true });
    await pool.query(`UPDATE status_page_subscribers SET unsubscribed_at = now() WHERE id = $1`, [subscriberId]);
    expect(await deliverStatusEmail(ctx, first.emailIds[0])).toBe("skipped");

    await pool.query(`UPDATE status_page_subscribers SET unsubscribed_at = NULL WHERE id = $1`, [subscriberId]);
    const second = await postStatusUpdate(pool, { postId: p.id, status: "monitoring", message: "y", actorId: null, notify: true });
    await pool.query(`UPDATE status_pages SET published = false WHERE id = $1`, [pageId]);
    expect(await deliverStatusEmail(ctx, second.emailIds[0])).toBe("skipped");
    expect(sent).toEqual([]);
    expect((await emailRows()).map((e) => e.status)).toEqual(["skipped", "skipped"]);
    // Unpublished pages don't queue emails at all.
    expect((await postStatusUpdate(pool, { postId: p.id, status: "resolved", message: "z", actorId: null, notify: true })).emailIds).toEqual([]);
  });

  it("retries failed sends and marks the row failed on the last attempt", async () => {
    const { pageId, serviceId } = await world();
    const p = await post(pageId, serviceId);
    const { emailIds } = await postStatusUpdate(pool, { postId: p.id, status: "identified", message: "x", actorId: null, notify: true });
    smtp = async () => {
      throw new Error("SMTP 421 try again later");
    };
    await expect(deliverStatusEmail(ctx, emailIds[0], false)).rejects.toThrow("SMTP 421");
    expect((await emailRows())[0]).toMatchObject({ status: "queued", attempts: 1, last_error: "SMTP 421 try again later" });
    await expect(deliverStatusEmail(ctx, emailIds[0], true)).rejects.toThrow("SMTP 421");
    expect((await emailRows())[0]).toMatchObject({ status: "failed", attempts: 2 });

    // Dead-lettered under the right organization, like every other job.
    const entry = await deadLetter(
      ctx,
      "notifications",
      { name: "deliver-status-email", id: "status-email-1", data: { statusEmailId: emailIds[0] }, attemptsMade: 5 } as unknown as Job,
      new Error("SMTP 421")
    );
    expect(entry.organizationId).toBe(fx.orgs.acme);
  });

  it("can't sign links without a secret, so it fails instead of sending broken ones", async () => {
    const { pageId, serviceId } = await world();
    const p = await post(pageId, serviceId);
    const { emailIds } = await postStatusUpdate(pool, { postId: p.id, status: "identified", message: "x", actorId: null, notify: true });
    await expect(deliverStatusEmail({ ...ctx, tokenSecret: undefined }, emailIds[0], true)).rejects.toThrow(/JWT_SECRET/);
    expect(sent).toEqual([]);
    expect((await emailRows())[0].status).toBe("failed");
  });

  it("re-drives queued emails whose job was lost", async () => {
    const { pageId, serviceId } = await world();
    const p = await post(pageId, serviceId);
    const { emailIds } = await postStatusUpdate(pool, { postId: p.id, status: "identified", message: "x", actorId: null, notify: true });
    await pool.query(`UPDATE status_page_emails SET created_at = now() - interval '5 minutes'`);
    const result = await sweep(ctx);
    expect(result.requeued).toBe(1);
    const job = await ctx.notificationsQueue.getJob(`status-email-${emailIds[0]}`);
    expect(job?.name).toBe("deliver-status-email");
  });
});

describe("maintenance windows", () => {
  it("start and complete on schedule, once, with an update and emails each time", async () => {
    const { pageId, serviceId } = await world();
    const now = Date.now();
    const m = await post(pageId, serviceId, "maintenance", { start: new Date(now - 60_000), end: new Date(now + 3600_000) });
    expect(await advanceMaintenance(ctx)).toBe(1);
    expect(await advanceMaintenance(ctx)).toBe(0);
    let row = await one<{ status: string; resolved_at: Date | null }>(`SELECT status, resolved_at FROM status_page_incidents WHERE id = $1`, [m.id]);
    expect(row.status).toBe("in_progress");

    expect(await advanceMaintenance(ctx, new Date(now + 2 * 3600_000))).toBe(1);
    row = await one(`SELECT status, resolved_at FROM status_page_incidents WHERE id = $1`, [m.id]);
    expect(row.status).toBe("completed");
    expect(row.resolved_at).not.toBeNull();

    const { rows: updates } = await pool.query(`SELECT status, message, created_by FROM status_page_updates WHERE status_page_incident_id = $1 ORDER BY id`, [m.id]);
    expect(updates).toEqual([
      { status: "in_progress", message: "Scheduled maintenance is now in progress.", created_by: null },
      { status: "completed", message: "Scheduled maintenance has been completed.", created_by: null },
    ]);
    expect((await emailRows()).map((e) => e.kind)).toEqual(["update", "update"]);
    const jobs = await ctx.notificationsQueue.getJobs(["waiting", "delayed", "prioritized"]);
    expect(jobs.filter((j) => j.name === "deliver-status-email")).toHaveLength(2);
  });

  it("goes straight to completed when the whole window was missed, and leaves cancelled ones alone", async () => {
    const { pageId, serviceId } = await world();
    const now = Date.now();
    const missed = await post(pageId, serviceId, "maintenance", { start: new Date(now - 7200_000), end: new Date(now - 3600_000) });
    await post(pageId, serviceId, "maintenance", { start: new Date(now - 7200_000), end: new Date(now - 3600_000), status: "cancelled" });
    await post(pageId, serviceId, "maintenance", { start: new Date(now + 3600_000), end: new Date(now + 7200_000) });
    expect(await advanceMaintenance(ctx)).toBe(1);
    expect((await one<{ status: string }>(`SELECT status FROM status_page_incidents WHERE id = $1`, [missed.id])).status).toBe("completed");
  });
});
