import { Queue, UnrecoverableError } from "bullmq";
import { Redis } from "ioredis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { queueChatEvent, readChatCredentials, sealChatCredentials, withTransaction } from "@irp/database";
import { resetFixtures, setupTestDatabase, type Fixtures } from "@irp/database/testing";
import { newChatIntegrationId, QUEUES } from "@irp/shared";
import type { ChatConfig, SlackCredentials } from "@irp/shared/chat-providers";
import { parseCredentialsKey } from "@irp/shared/crypto";
import type { Pool } from "pg";
import { rulesDrafter } from "../src/ai-drafter";
import { deliverChatNotification } from "../src/chat";
import type { WorkerContext } from "../src/context";
import { escalateIncident } from "../src/escalation";
import { rulesInvestigator } from "../src/investigator/investigators";
import { sweep } from "../src/sweeper";

// Slack / Discord delivery against a fake provider API: the incident card and
// its live updates, and every way delivery fails — revoked and expired
// credentials, removed permissions, deleted channels, outages, rate limits.

type Call = { url: string; method: string; body: Record<string, unknown>; auth?: string };
let calls: Call[] = [];
let reply: (call: Call) => { status?: number; body: unknown } = () => ({ body: { ok: true } });
let seq = 0;

const fakeFetch = async (url: string, init: RequestInit = {}) => {
  const raw = String(init.body ?? "");
  const body = raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
  const call: Call = { url, method: init.method ?? "GET", body, auth: (init.headers as Record<string, string>)?.Authorization };
  calls.push(call);
  const { status = 200, body: out } = reply(call);
  return new Response(JSON.stringify(out), { status, headers: { "Content-Type": "application/json" } });
};

// Default provider behaviour: Slack answers ok with a ts, Discord with an id.
const healthy = (c: Call) => {
  seq++;
  if (c.url.includes("slack.test")) return { body: { ok: true, ts: `1765.${seq}`, channel: "C1" } };
  return { body: { id: `msg-${seq}` } };
};

let pool: Pool;
let ctx: WorkerContext;
let fx: Fixtures;
const chat: ChatConfig = {
  credentialsKey: parseCredentialsKey(Buffer.alloc(32, 9).toString("base64")),
  slack: { clientId: "1.2", clientSecret: "slack-secret", signingSecret: "s" },
  discord: { applicationId: "9", clientSecret: "d", publicKey: "00".repeat(32), botToken: "bot-token" },
  fetch: fakeFetch,
  slackApiUrl: "https://slack.test/api",
  discordApiUrl: "https://discord.test/api/v10",
};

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
    chat,
    drafter: rulesDrafter,
    investigator: rulesInvestigator,
    email: async () => ({ messageId: null }),
    webOrigin: "https://fireline.test",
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
  calls = [];
  reply = healthy;
});

async function connect(provider: "slack" | "discord", creds?: Record<string, unknown>, orgId = fx.orgs.acme) {
  const publicId = newChatIntegrationId();
  const { rows } = await pool.query(
    `INSERT INTO chat_integrations (organization_id, public_id, provider, workspace_id, channel_id, events, credentials)
     VALUES ($1, $2, $3, $4, 'C_INC', ARRAY['incident.triggered','incident.severity_increased','incident.escalated','incident.acknowledged','incident.resolved'], $5)
     RETURNING id, public_id`,
    [orgId, publicId, provider, `${provider}-${orgId}-${publicId.slice(-4)}`, sealChatCredentials(chat, publicId, creds ?? (provider === "slack" ? { botToken: "xoxb-1" } : { accessToken: "g" }))]
  );
  return rows[0] as { id: number; public_id: string };
}

async function openIncident(orgId = fx.orgs.acme, serviceId = fx.services.checkout) {
  const { rows } = await pool.query(
    `INSERT INTO incidents (organization_id, number, service_id, title, severity) VALUES ($1, 142, $2, 'Checkout API unavailable', 'sev1') RETURNING id`,
    [orgId, serviceId]
  );
  return rows[0].id as number;
}

const queueEvent = (event: Parameters<typeof queueChatEvent>[1], incidentId: number, opts?: Parameters<typeof queueChatEvent>[3]) =>
  withTransaction(pool, (db) => queueChatEvent(db, event, incidentId, opts));

const row = async (id: number) =>
  (await pool.query(`SELECT status, attempts, last_error, error_code, provider_message_id FROM chat_notifications WHERE id = $1`, [id])).rows[0];
const integration = async (id: number) => (await pool.query(`SELECT status, status_reason FROM chat_integrations WHERE id = $1`, [id])).rows[0];

describe("chat delivery", () => {
  it("posts the incident card to Slack, then replies in its thread and refreshes the card", async () => {
    const slack = await connect("slack");
    const incidentId = await openIncident();
    const [triggered] = await queueEvent("incident.triggered", incidentId);
    expect(await deliverChatNotification(ctx, triggered)).toBe("sent");
    expect(calls[0]).toMatchObject({ url: "https://slack.test/api/chat.postMessage", auth: "Bearer xoxb-1", body: { channel: "C_INC" } });
    const ts = (await row(triggered)).provider_message_id;
    expect((await pool.query(`SELECT message_id FROM chat_incident_messages WHERE integration_id = $1`, [slack.id])).rows[0].message_id).toBe(ts);

    await pool.query(`UPDATE incidents SET status = 'acknowledged', acknowledged_at = now() WHERE id = $1`, [incidentId]);
    const [ack] = await queueEvent("incident.acknowledged", incidentId, { actor: "Sam" });
    calls = [];
    expect(await deliverChatNotification(ctx, ack)).toBe("sent");
    expect(calls.map((c) => c.url)).toEqual(["https://slack.test/api/chat.postMessage", "https://slack.test/api/chat.update"]);
    expect(calls[0].body).toMatchObject({ thread_ts: ts, text: "👀 Acknowledged by Sam" });
    // The refreshed card has no Acknowledge button any more.
    const actions = (calls[1].body.blocks as { type: string; elements?: { action_id: string }[] }[]).find((b) => b.type === "actions")!;
    expect(actions.elements!.map((e) => e.action_id)).toEqual(["fireline_assign", "fireline_details", "fireline_open"]);
    expect(calls[1].body).toMatchObject({ ts, channel: "C_INC" });
  });

  it("posts to Discord with mentions disabled, replying to the card", async () => {
    await connect("discord");
    const incidentId = await openIncident();
    const [triggered] = await queueEvent("incident.triggered", incidentId);
    await deliverChatNotification(ctx, triggered);
    expect(calls[0]).toMatchObject({ url: "https://discord.test/api/v10/channels/C_INC/messages", method: "POST", auth: "Bot bot-token" });
    expect(calls[0].body.allowed_mentions).toEqual({ parse: [] });
    const cardId = (await row(triggered)).provider_message_id;

    const [escalated] = await queueEvent("incident.escalated", incidentId, { details: { level: 2 } });
    calls = [];
    await deliverChatNotification(ctx, escalated);
    expect(calls[0].body).toMatchObject({ content: "📣 Escalated to level 2 (no acknowledgement yet)", message_reference: { message_id: cardId } });
    expect(calls[1]).toMatchObject({ method: "PATCH", url: `https://discord.test/api/v10/channels/C_INC/messages/${cardId}` });
  });

  it("an automatic escalation by the worker queues a chat message too", async () => {
    await connect("slack");
    const incidentId = await openIncident();
    await pool.query(`UPDATE incidents SET next_escalation_at = now() WHERE id = $1`, [incidentId]);
    await escalateIncident(ctx, incidentId); // step 1: the first page, not an escalation
    await pool.query(`UPDATE incidents SET next_escalation_at = now() WHERE id = $1`, [incidentId]);
    await escalateIncident(ctx, incidentId); // step 2
    const { rows } = await pool.query(`SELECT id, event, payload FROM chat_notifications`);
    expect(rows.map((r) => r.event)).toEqual(["incident.escalated"]);
    expect(rows[0].payload.details).toEqual({ level: 2 });
    expect(await ctx.chatQueue.getJob(`chat-${rows[0].id}`)).toBeDefined();
  });

  it("revoked Slack token: fails the row without retrying and flags the integration for reconnection", async () => {
    const slack = await connect("slack");
    const incidentId = await openIncident();
    const [id] = await queueEvent("incident.triggered", incidentId);
    reply = () => ({ body: { ok: false, error: "token_revoked" } });
    expect(await deliverChatNotification(ctx, id, false)).toBe("disabled"); // not the final attempt, and still no retry
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 1, error_code: "token_revoked" });
    expect(await integration(slack.id)).toMatchObject({ status: "needs_reconnect", status_reason: expect.stringMatching(/revoked/) });

    // Later events skip it until an admin reconnects.
    expect(await queueEvent("incident.acknowledged", incidentId)).toEqual([]);
  });

  it("Discord bot lost a permission: same, with a message saying what to fix", async () => {
    const discord = await connect("discord");
    const [id] = await queueEvent("incident.triggered", await openIncident());
    reply = () => ({ status: 403, body: { code: 50013, message: "Missing Permissions" } });
    expect(await deliverChatNotification(ctx, id)).toBe("disabled");
    expect(await row(id)).toMatchObject({ status: "failed", error_code: "discord:50013" });
    expect((await integration(discord.id)).status_reason).toMatch(/Send Messages/);
  });

  it("deleted channel: marks the channel unavailable", async () => {
    const slack = await connect("slack");
    const [id] = await queueEvent("incident.triggered", await openIncident());
    reply = () => ({ body: { ok: false, error: "channel_not_found" } });
    await deliverChatNotification(ctx, id);
    expect(await integration(slack.id)).toMatchObject({ status: "channel_unavailable" });
  });

  it("expired Slack token: refreshes it, re-encrypts it and sends", async () => {
    const slack = await connect("slack", { botToken: "xoxe-old", refreshToken: "xoxe-1-refresh", expiresAt: new Date(Date.now() - 1000).toISOString() });
    const [id] = await queueEvent("incident.triggered", await openIncident());
    reply = (c) =>
      c.url.endsWith("/oauth.v2.access")
        ? { body: { ok: true, access_token: "xoxe-new", token_type: "bot", scope: "chat:write", refresh_token: "xoxe-1-refresh2", expires_in: 43200 } }
        : healthy(c);
    expect(await deliverChatNotification(ctx, id)).toBe("sent");
    expect(calls[0]).toMatchObject({ url: "https://slack.test/api/oauth.v2.access", body: { grant_type: "refresh_token", refresh_token: "xoxe-1-refresh" } });
    expect(calls[1].auth).toBe("Bearer xoxe-new");
    const { rows } = await pool.query(`SELECT public_id, credentials, credentials_expire_at FROM chat_integrations WHERE id = $1`, [slack.id]);
    expect(rows[0].credentials).not.toContain("xoxe");
    expect(readChatCredentials<SlackCredentials>(chat, rows[0])).toMatchObject({ botToken: "xoxe-new", refreshToken: "xoxe-1-refresh2" });
    expect(rows[0].credentials_expire_at.getTime()).toBeGreaterThan(Date.now() + 40_000_000);
  });

  it("expired Slack token whose refresh is refused: needs reconnect", async () => {
    const slack = await connect("slack", { botToken: "xoxe-old", refreshToken: "bad", expiresAt: new Date(Date.now() - 1000).toISOString() });
    const [id] = await queueEvent("incident.triggered", await openIncident());
    reply = () => ({ body: { ok: false, error: "invalid_refresh_token" } });
    expect(await deliverChatNotification(ctx, id)).toBe("disabled");
    expect(await integration(slack.id)).toMatchObject({ status: "needs_reconnect" });
    expect(calls.filter((c) => c.url.endsWith("chat.postMessage"))).toHaveLength(0);
  });

  it("transient failures are retried with backoff and the row fails only on the last attempt", async () => {
    const slack = await connect("slack");
    const [id] = await queueEvent("incident.triggered", await openIncident());
    reply = () => ({ status: 503, body: {} });
    await expect(deliverChatNotification(ctx, id, false)).rejects.toThrow(/HTTP 503/);
    expect(await row(id)).toMatchObject({ status: "queued", attempts: 1 });
    reply = () => ({ status: 429, body: { ok: false } });
    await expect(deliverChatNotification(ctx, id, false)).rejects.toThrow(/rate limit/);
    reply = () => ({ status: 503, body: {} });
    await expect(deliverChatNotification(ctx, id, true)).rejects.toThrow();
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 3, error_code: "http_503" });
    expect(await integration(slack.id)).toMatchObject({ status: "active" }); // an outage isn't the admin's problem
  });

  it("a malformed request is not retried (dead-lettered for review)", async () => {
    await connect("slack");
    const [id] = await queueEvent("incident.triggered", await openIncident());
    reply = () => ({ body: { ok: false, error: "invalid_blocks" } });
    await expect(deliverChatNotification(ctx, id, false)).rejects.toBeInstanceOf(UnrecoverableError);
    expect(await row(id)).toMatchObject({ status: "failed" });
  });

  it("sends a row once even when the job runs twice (lease + status check)", async () => {
    await connect("slack");
    const [id] = await queueEvent("incident.triggered", await openIncident());
    const results = await Promise.all([deliverChatNotification(ctx, id), deliverChatNotification(ctx, id)]);
    expect(results.sort()).toEqual(["sent", "skipped"]);
    expect(calls.filter((c) => c.url.endsWith("chat.postMessage"))).toHaveLength(1);
    expect(await deliverChatNotification(ctx, id)).toBe("skipped");
  });

  it("waits for the incident card before replying, and posts a card itself if that one never arrives", async () => {
    await connect("slack");
    const incidentId = await openIncident();
    const [triggered] = await queueEvent("incident.triggered", incidentId);
    const [ack] = await queueEvent("incident.acknowledged", incidentId, { actor: "Sam" });
    await expect(deliverChatNotification(ctx, ack, false)).rejects.toThrow(/Waiting for the incident card/);
    expect(calls).toHaveLength(0);
    expect(await row(ack)).toMatchObject({ status: "queued", attempts: 0 });

    // The card's own row failed for good; the last attempt posts a card with the event as headline.
    await pool.query(`UPDATE chat_notifications SET status = 'failed' WHERE id = $1`, [triggered]);
    expect(await deliverChatNotification(ctx, ack, false)).toBe("sent");
    const blocks = JSON.stringify(calls[0].body.blocks);
    expect(blocks).toContain("Acknowledged by Sam");
  });

  it("skips queued rows of an integration that was disabled meanwhile", async () => {
    const slack = await connect("slack");
    const [id] = await queueEvent("incident.triggered", await openIncident());
    await pool.query(`UPDATE chat_integrations SET enabled = false WHERE id = $1`, [slack.id]);
    expect(await deliverChatNotification(ctx, id)).toBe("skipped");
    expect(await row(id)).toMatchObject({ status: "skipped", last_error: "Integration disabled" });
    expect(calls).toHaveLength(0);
  });

  it("only the incident's own organization's channels get messages", async () => {
    await connect("slack");
    await connect("slack", undefined, fx.orgs.other);
    const ids = await queueEvent("incident.triggered", await openIncident(fx.orgs.other, fx.services.other));
    expect(ids).toHaveLength(1);
    const { rows } = await pool.query(`SELECT organization_id FROM chat_notifications`);
    expect(rows).toEqual([{ organization_id: fx.orgs.other }]);
  });

  it("the sweeper re-drives rows whose job was lost", async () => {
    await connect("slack");
    const [id] = await queueEvent("incident.triggered", await openIncident());
    await pool.query(`UPDATE chat_notifications SET created_at = now() - interval '1 minute' WHERE id = $1`, [id]);
    await sweep(ctx);
    expect(await ctx.chatQueue.getJob(`chat-${id}`)).toBeDefined();
  });
});
