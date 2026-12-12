import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readChatCredentials, sealChatCredentials } from "@irp/database";
import { TEST_KEYS } from "@irp/database/testing";
import { newChatIntegrationId } from "@irp/shared";
import type { ChatConfig, SlackCredentials } from "@irp/shared/chat-providers";
import { parseCredentialsKey, signSlackRequest, verifyToken } from "@irp/shared/crypto";
import { createApp } from "../src/app";
import { createTestContext, type TestContext } from "./helpers";

// Slack / Discord: install flows, interactions (signatures, replay,
// duplicate clicks, account linking), authorization through the normal
// incident commands, and organization isolation. The providers' HTTP APIs
// are a fake fetch that records every call.

type Call = { url: string; method: string; body: string; headers: Record<string, string> };
let calls: Call[] = [];
let providerReply: (call: Call) => { status?: number; body: unknown } = () => ({ body: { ok: true } });

const fakeFetch = async (url: string, init: RequestInit = {}) => {
  const call: Call = { url, method: init.method ?? "GET", body: String(init.body ?? ""), headers: (init.headers ?? {}) as Record<string, string> };
  calls.push(call);
  const { status = 200, body } = providerReply(call);
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
};

const SIGNING_SECRET = "slack-signing-secret-for-tests";
let discordKey: KeyObject;
let chat: ChatConfig;
let t: TestContext;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  t = await createTestContext();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  discordKey = privateKey;
  chat = {
    credentialsKey: parseCredentialsKey(Buffer.alloc(32, 3).toString("base64")),
    slack: { clientId: "111.222", clientSecret: "slack-client-secret", signingSecret: SIGNING_SECRET },
    discord: {
      applicationId: "9000",
      clientSecret: "discord-client-secret",
      publicKey: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
      botToken: "discord-bot-token",
    },
    fetch: fakeFetch,
    slackApiUrl: "https://slack.test/api",
    discordApiUrl: "https://discord.test/api/v10",
    slackResponseHost: "hooks.slack.com",
  };
  app = createApp({ ...t.deps, chat });
});
afterAll(() => t.close());
beforeEach(async () => {
  await t.reset();
  calls = [];
  providerReply = () => ({ body: { ok: true } });
});

const api = () => request(app);

async function connect(provider: "slack" | "discord", orgId = t.fx.orgs.acme, workspaceId = provider === "slack" ? "T_ACME" : "G_ACME") {
  const publicId = newChatIntegrationId();
  const creds = provider === "slack" ? { botToken: "xoxb-acme" } : { accessToken: "discord-grant" };
  const { rows } = await t.deps.pool.query(
    `INSERT INTO chat_integrations (organization_id, public_id, provider, workspace_id, workspace_name, channel_id, channel_name, events, credentials)
     VALUES ($1, $2, $3, $4, 'Acme HQ', 'C_INCIDENTS', 'incidents',
             ARRAY['incident.triggered','incident.severity_increased','incident.escalated','incident.acknowledged','incident.resolved'], $5)
     RETURNING id`,
    [orgId, publicId, provider, workspaceId, sealChatCredentials(chat, publicId, creds)]
  );
  return rows[0].id as number;
}

async function link(userId: number, provider: "slack" | "discord", providerUserId: string, orgId = t.fx.orgs.acme, workspaceId = provider === "slack" ? "T_ACME" : "G_ACME") {
  await t.deps.pool.query(
    `INSERT INTO chat_user_links (organization_id, user_id, provider, workspace_id, provider_user_id) VALUES ($1, $2, $3, $4, $5)`,
    [orgId, userId, provider, workspaceId, providerUserId]
  );
}

async function openIncident(key = TEST_KEYS.checkout, dedup = "checkout") {
  const res = await t.alert(key, { title: "Checkout API unavailable", severity: "critical", source: "probe", deduplicationKey: dedup });
  expect(res.status).toBe(202);
  const { rows } = await t.deps.pool.query(`SELECT id, number, organization_id FROM incidents ORDER BY id DESC LIMIT 1`);
  return rows[0] as { id: number; number: number; organization_id: number };
}

let clickSeq = 0;
function slackClick(
  { team = "T_ACME", user = "U_SAM", action = "ack", number, triggerId = `trig-${++clickSeq}` }: { team?: string; user?: string; action?: string; number: number; triggerId?: string },
  { secret = SIGNING_SECRET, ts }: { secret?: string; ts?: number } = {}
) {
  const payload = {
    type: "block_actions",
    team: { id: team },
    user: { id: user, name: user.toLowerCase() },
    trigger_id: triggerId,
    response_url: `https://hooks.slack.com/actions/${team}/1/${triggerId}`,
    actions: [{ action_id: `fireline_${action}`, value: String(number), action_ts: "1765000000.1" }],
  };
  const body = new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
  const signed = signSlackRequest(secret, body, ts);
  return api()
    .post("/api/v1/chat/slack/interactions")
    .set("Content-Type", "application/x-www-form-urlencoded")
    .set("X-Slack-Request-Timestamp", signed.timestamp)
    .set("X-Slack-Signature", signed.signature)
    .send(body);
}

// The ephemeral answer Slack would show the clicker.
const lastSlackAnswer = () => {
  const call = [...calls].reverse().find((c) => c.url.startsWith("https://hooks.slack.com/"));
  return call ? (JSON.parse(call.body).text as string) : null;
};

function discordInteraction(payload: Record<string, unknown>, { tamper = false, ts = Math.floor(Date.now() / 1000) } = {}) {
  const body = JSON.stringify(payload);
  const signature = sign(null, Buffer.from(`${ts}${body}`), discordKey).toString("hex");
  return api()
    .post("/api/v1/chat/discord/interactions")
    .set("Content-Type", "application/json")
    .set("X-Signature-Timestamp", String(ts))
    .set("X-Signature-Ed25519", signature)
    .send(tamper ? body.replace("G_ACME", "G_EVIL") : body);
}

const timeline = async (incidentId: number, type: string) =>
  (await t.deps.pool.query(`SELECT message FROM timeline_events WHERE incident_id = $1 AND event_type = $2`, [incidentId, type])).rows;

describe("installing Slack and Discord", () => {
  it("runs the Slack OAuth flow and stores only encrypted credentials", async () => {
    providerReply = (c) =>
      c.url.endsWith("/oauth.v2.access")
        ? {
            body: {
              ok: true,
              access_token: "xoxb-very-secret",
              token_type: "bot",
              scope: "chat:write,channels:read",
              bot_user_id: "B1",
              team: { id: "T_NEW", name: "New Co" },
              incoming_webhook: { channel: "#ops", channel_id: "C_OPS" },
            },
          }
        : { body: { ok: true } };

    expect((await api().post("/api/v1/chat-integrations/slack/install").set(await t.as("sam"))).status).toBe(403);
    const install = await api().post("/api/v1/chat-integrations/slack/install").set(await t.as("alex"));
    expect(install.status).toBe(200);
    const url = new URL(install.body.url);
    expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:3000/chat-integrations/callback/slack");
    const state = url.searchParams.get("state")!;

    // Another admin (other org) can't finish alex's install.
    expect((await api().post("/api/v1/chat-integrations/slack/callback").set(await t.as("eve")).send({ code: "c", state })).status).toBe(400);

    const done = await api().post("/api/v1/chat-integrations/slack/callback").set(await t.as("alex")).send({ code: "the-code", state });
    expect(done.status).toBe(201);
    expect(done.body.integration).toMatchObject({ provider: "slack", workspace_name: "New Co", channel_id: "C_OPS", channel_name: "ops", status: "active" });
    expect(JSON.stringify(done.body)).not.toContain("xoxb");
    const exchange = calls.find((c) => c.url.endsWith("/oauth.v2.access"))!;
    expect(exchange.body).toContain("code=the-code");

    const { rows } = await t.deps.pool.query(`SELECT public_id, credentials FROM chat_integrations`);
    expect(rows[0].credentials).not.toContain("xoxb");
    expect(readChatCredentials<SlackCredentials>(chat, rows[0]).botToken).toBe("xoxb-very-secret");

    // The state is single use.
    expect((await api().post("/api/v1/chat-integrations/slack/callback").set(await t.as("alex")).send({ code: "c", state })).status).toBe(400);
    const audit = await t.deps.pool.query(`SELECT action FROM audit_log WHERE action LIKE 'chat_integration.%'`);
    expect(audit.rows.map((r) => r.action)).toEqual(["chat_integration.connect"]);
  });

  it("installs the Discord bot and refuses a server already connected to another organization", async () => {
    await connect("discord", t.fx.orgs.other, "G_TAKEN");
    providerReply = (c) =>
      c.url.endsWith("/oauth2/token")
        ? { body: { access_token: "grant", token_type: "Bearer", scope: "bot applications.commands", guild: { id: "G_TAKEN", name: "Taken" } } }
        : { body: {} };
    const install = await api().post("/api/v1/chat-integrations/discord/install").set(await t.as("alex"));
    const url = new URL(install.body.url);
    expect(url.searchParams.get("scope")).toBe("bot applications.commands");
    expect(url.searchParams.get("permissions")).toBe("84992");
    const res = await api()
      .post("/api/v1/chat-integrations/discord/callback")
      .set(await t.as("alex"))
      .send({ code: "c", state: url.searchParams.get("state") });
    expect(res.status).toBe(409);
    const token = calls.find((c) => c.url.endsWith("/oauth2/token"))!;
    expect(token.headers.Authorization).toBe(`Basic ${Buffer.from("9000:discord-client-secret").toString("base64")}`);
  });

  it("lets admins pick only a channel the bot can see, and lists no credentials", async () => {
    const id = await connect("slack");
    providerReply = (c) =>
      c.url.endsWith("/conversations.list")
        ? { body: { ok: true, channels: [{ id: "C_SRE", name: "sre", is_private: false, is_archived: false }] } }
        : { body: { ok: true } };
    const channels = await api().get(`/api/v1/chat-integrations/${id}/channels`).set(await t.as("alex"));
    expect(channels.body.channels).toEqual([{ id: "C_SRE", name: "sre", isPrivate: false }]);
    expect(calls[0].headers.Authorization).toBe("Bearer xoxb-acme");

    expect((await api().patch(`/api/v1/chat-integrations/${id}`).set(await t.as("alex")).send({ channelId: "C_NOPE" })).status).toBe(400);
    const ok = await api().patch(`/api/v1/chat-integrations/${id}`).set(await t.as("alex")).send({ channelId: "C_SRE", events: ["incident.triggered"] });
    expect(ok.body.integration).toMatchObject({ channel_id: "C_SRE", channel_name: "sre", events: ["incident.triggered"] });

    // Other organizations can't see or touch it.
    expect((await api().patch(`/api/v1/chat-integrations/${id}`).set(await t.as("eve")).send({ enabled: false })).status).toBe(404);
    const list = await api().get("/api/v1/chat-integrations").set(await t.as("alex"));
    expect(list.body.integrations).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toMatch(/credentials"|xoxb/);
    expect((await api().get("/api/v1/chat-integrations").set(await t.as("eve"))).body.integrations).toHaveLength(0);
  });

  it("marks the integration for reconnection when the provider says the token was revoked", async () => {
    const id = await connect("slack");
    providerReply = () => ({ body: { ok: false, error: "token_revoked" } });
    const res = await api().get(`/api/v1/chat-integrations/${id}/channels`).set(await t.as("alex"));
    expect(res.status).toBe(502);
    const { rows } = await t.deps.pool.query(`SELECT status, status_reason FROM chat_integrations WHERE id = $1`, [id]);
    expect(rows[0].status).toBe("needs_reconnect");
    expect(rows[0].status_reason).toMatch(/revoked/);
  });

  it("revokes the credentials and removes links on disconnect", async () => {
    const id = await connect("slack");
    await link(t.fx.users.sam, "slack", "U_SAM");
    expect((await api().delete(`/api/v1/chat-integrations/${id}`).set(await t.as("alex"))).status).toBe(204);
    expect(calls.map((c) => c.url)).toContain("https://slack.test/api/auth.revoke");
    expect((await t.deps.pool.query(`SELECT 1 FROM chat_user_links`)).rowCount).toBe(0);
    expect((await t.deps.pool.query(`SELECT 1 FROM chat_integrations`)).rowCount).toBe(0);
  });
});

describe("incident notifications are saved before sending", () => {
  it("queues one row per connected channel of the incident's own organization", async () => {
    await connect("slack");
    await connect("discord");
    await connect("slack", t.fx.orgs.other, "T_OTHER");
    const disabled = await connect("discord", t.fx.orgs.acme, "G_OFF");
    await t.deps.pool.query(`UPDATE chat_integrations SET enabled = false WHERE id = $1`, [disabled]);

    await openIncident();
    const { rows } = await t.deps.pool.query(
      `SELECT c.workspace_id, n.event, n.status, n.payload FROM chat_notifications n JOIN chat_integrations c ON c.id = n.integration_id ORDER BY n.id`
    );
    expect(rows.map((r) => [r.workspace_id, r.event, r.status])).toEqual([
      ["T_ACME", "incident.triggered", "queued"],
      ["G_ACME", "incident.triggered", "queued"],
    ]);
    expect(rows[0].payload.incident).toMatchObject({ title: "Checkout API unavailable", severity: "sev1", status: "triggered" });
  });

  it("reports severity increases but not decreases", async () => {
    await connect("slack");
    const alex = await t.as("alex");
    const res = await api().post("/api/v1/incidents").set(alex).send({ title: "Checkout slow", severity: "sev3", serviceId: t.fx.services.checkout });
    expect(res.status).toBe(201);
    const inc = [res.body.incident];
    await api().post(`/api/v1/incidents/${inc[0].number}/severity`).set(alex).send({ severity: "sev1" });
    await api().post(`/api/v1/incidents/${inc[0].number}/severity`).set(alex).send({ severity: "sev2" });
    const { rows } = await t.deps.pool.query(`SELECT event, payload FROM chat_notifications ORDER BY id`);
    expect(rows.map((r) => r.event)).toEqual(["incident.triggered", "incident.severity_increased"]);
    expect(rows[1].payload).toMatchObject({ actor: "Alex", details: { from: "sev3", to: "sev1" } });
  });
});

describe("Slack interactions", () => {
  it("refuses requests that aren't signed by Slack, or are too old to be fresh", async () => {
    await connect("slack");
    const inc = await openIncident();
    expect((await slackClick({ number: inc.number }, { secret: "wrong" })).status).toBe(401);
    expect((await slackClick({ number: inc.number }, { ts: Math.floor(Date.now() / 1000) - 600 })).status).toBe(401);
    const unsigned = await api().post("/api/v1/chat/slack/interactions").type("form").send("payload={}");
    expect(unsigned.status).toBe(401);
    expect((await t.deps.pool.query(`SELECT status FROM incidents WHERE id = $1`, [inc.id])).rows[0].status).toBe("triggered");
  });

  it("asks an unlinked user to link their account, and the link only works in the workspace's organization", async () => {
    await connect("slack");
    const inc = await openIncident();
    expect((await slackClick({ number: inc.number, user: "U_NEW" })).status).toBe(200);
    const answer = lastSlackAnswer()!;
    expect(answer).toMatch(/Link your Slack account/);
    const token = decodeURIComponent(answer.match(/token=([^\s]+)/)![1]);
    expect(verifyToken(t.deps.jwtSecret, "chat-link", token)).toMatchObject({ p: "slack", w: "T_ACME", u: "U_NEW" });

    expect((await api().post("/api/v1/chat-integrations/links").set(await t.as("eve")).send({ token })).status).toBe(403);
    expect((await api().post("/api/v1/chat-integrations/links").set(await t.as("sam")).send({ token: token + "x" })).status).toBe(400);
    const linked = await api().post("/api/v1/chat-integrations/links").set(await t.as("sam")).send({ token });
    expect(linked.status).toBe(201);

    await slackClick({ number: inc.number, user: "U_NEW" });
    expect(lastSlackAnswer()).toBe(`You acknowledged INC-${inc.number}. Escalation has stopped.`);
    expect((await api().get("/api/v1/chat-integrations").set(await t.as("sam"))).body.links).toHaveLength(1);
  });

  it("acknowledges through the normal incident commands: timeline, audit, live update queued", async () => {
    await connect("slack");
    await link(t.fx.users.sam, "slack", "U_SAM");
    const inc = await openIncident();
    await slackClick({ number: inc.number });

    const { rows } = await t.deps.pool.query(`SELECT status, commander_id, next_escalation_at FROM incidents WHERE id = $1`, [inc.id]);
    expect(rows[0]).toMatchObject({ status: "acknowledged", commander_id: t.fx.users.sam, next_escalation_at: null });
    expect(await timeline(inc.id, "INCIDENT_ACKNOWLEDGED")).toEqual([{ message: "Acknowledged: via Slack" }]);
    const audit = await t.deps.pool.query(`SELECT action, actor_user_id FROM audit_log WHERE action IN ('incident.acknowledged', 'chat.acknowledge') ORDER BY id`);
    expect(audit.rows).toEqual([
      { action: "incident.acknowledged", actor_user_id: t.fx.users.sam },
      { action: "chat.acknowledge", actor_user_id: t.fx.users.sam },
    ]);
    const events = await t.deps.pool.query(`SELECT event, payload FROM chat_notifications ORDER BY id`);
    expect(events.rows.map((r) => r.event)).toEqual(["incident.triggered", "incident.acknowledged"]);
    expect(events.rows[1].payload.actor).toBe("Sam");
    expect(await t.deps.queues.chat.getJob(`chat-${(await t.deps.pool.query(`SELECT max(id) FROM chat_notifications`)).rows[0].max}`)).toBeDefined();
  });

  it("makes a replayed request and repeated clicks idempotent", async () => {
    await connect("slack");
    await link(t.fx.users.sam, "slack", "U_SAM");
    await link(t.fx.users.jordan, "slack", "U_JORDAN");
    const inc = await openIncident();

    await slackClick({ number: inc.number, triggerId: "same" });
    const first = lastSlackAnswer();
    await slackClick({ number: inc.number, triggerId: "same" }); // the same request again
    expect(lastSlackAnswer()).toBe(first);

    // Five more clicks at once, from two people.
    await Promise.all([1, 2, 3, 4, 5].map((i) => slackClick({ number: inc.number, user: i % 2 ? "U_SAM" : "U_JORDAN" })));
    expect(lastSlackAnswer()).toMatch(/already acknowledged \(commander: Sam\)/);
    expect(await timeline(inc.id, "INCIDENT_ACKNOWLEDGED")).toHaveLength(1);
    expect((await t.deps.pool.query(`SELECT 1 FROM audit_log WHERE action = 'incident.acknowledged'`)).rowCount).toBe(1);
    expect((await t.deps.pool.query(`SELECT 1 FROM chat_notifications WHERE event = 'incident.acknowledged'`)).rowCount).toBe(1);
    const outcomes = await t.deps.pool.query(`SELECT outcome, count(*)::int AS n FROM chat_interactions GROUP BY outcome ORDER BY outcome`);
    expect(outcomes.rows).toEqual([
      { outcome: "already_done", n: 5 },
      { outcome: "done", n: 1 },
    ]);
  });

  it("applies the same authorization as the web app (observers can't acknowledge)", async () => {
    await connect("slack");
    await link(t.fx.users.jordan, "slack", "U_JORDAN");
    const inc = await openIncident();
    expect(
      (await api().post(`/api/v1/incidents/${inc.number}/responders`).set(await t.as("jordan")).send({ role: "observer" })).status
    ).toBe(201);
    await slackClick({ number: inc.number, user: "U_JORDAN" });
    expect(lastSlackAnswer()).toMatch(/Observers can't change the incident/);
    expect((await t.deps.pool.query(`SELECT status FROM incidents WHERE id = $1`, [inc.id])).rows[0].status).toBe("triggered");
  });

  it("assigns the clicker: commander when nobody leads yet, then 'already on it'", async () => {
    await connect("slack");
    await link(t.fx.users.sam, "slack", "U_SAM");
    const inc = await openIncident();
    await slackClick({ number: inc.number, action: "assign" });
    expect(lastSlackAnswer()).toBe(`You're now the incident commander of INC-${inc.number}.`);
    await slackClick({ number: inc.number, action: "assign" });
    expect(lastSlackAnswer()).toBe(`You're already on INC-${inc.number} (commander).`);
    expect((await t.deps.pool.query(`SELECT commander_id FROM incidents WHERE id = $1`, [inc.id])).rows[0].commander_id).toBe(t.fx.users.sam);
    await slackClick({ number: inc.number, action: "details" });
    expect(lastSlackAnswer()).toMatch(/Checkout API unavailable[\s\S]*Responders: Sam \(commander\)/);
  });

  it("keeps organizations apart: a workspace only reaches its own organization's incidents", async () => {
    await connect("slack");
    await connect("slack", t.fx.orgs.other, "T_OTHER");
    await link(t.fx.users.sam, "slack", "U_SAM");
    await link(t.fx.users.eve, "slack", "U_EVE", t.fx.orgs.other, "T_OTHER");
    const otherIncident = await openIncident(TEST_KEYS.other, "other");

    // Sam, from Acme's workspace, names the other org's incident number.
    const before = (await t.deps.pool.query(`SELECT count(*)::int AS n FROM incidents WHERE organization_id = $1`, [t.fx.orgs.acme])).rows[0].n;
    await slackClick({ number: otherIncident.number });
    expect(before).toBe(0);
    expect(lastSlackAnswer()).toBe(`INC-${otherIncident.number} not found`);
    // A link of Eve's (other org) doesn't count in Acme's workspace.
    await slackClick({ number: otherIncident.number, user: "U_EVE" });
    expect(lastSlackAnswer()).toMatch(/Link your Slack account/);
    expect((await t.deps.pool.query(`SELECT status FROM incidents WHERE id = $1`, [otherIncident.id])).rows[0].status).toBe("triggered");
    // From her own workspace it works.
    await slackClick({ team: "T_OTHER", user: "U_EVE", number: otherIncident.number });
    expect((await t.deps.pool.query(`SELECT status FROM incidents WHERE id = $1`, [otherIncident.id])).rows[0].status).toBe("acknowledged");
  });

  it("answers workspaces that aren't connected, or are switched off", async () => {
    const id = await connect("slack");
    await slackClick({ team: "T_UNKNOWN", number: 1 });
    expect(lastSlackAnswer()).toMatch(/isn't connected/);
    await t.deps.pool.query(`UPDATE chat_integrations SET enabled = false WHERE id = $1`, [id]);
    await slackClick({ number: 1 });
    expect(lastSlackAnswer()).toMatch(/turned off/);
  });
});

describe("Discord interactions", () => {
  const component = (customId: string, userId = "D_SAM", id = `ix-${++clickSeq}`) => ({
    id,
    type: 3,
    guild_id: "G_ACME",
    member: { user: { id: userId, username: "sam" } },
    data: { custom_id: customId },
  });

  it("answers Discord's endpoint verification ping and refuses bad signatures", async () => {
    await connect("discord");
    expect((await discordInteraction({ type: 1 })).body).toEqual({ type: 1 });
    expect((await discordInteraction(component("fireline:ack:1"), { tamper: true })).status).toBe(401);
    expect((await discordInteraction({ type: 1 }, { ts: Math.floor(Date.now() / 1000) - 3600 })).status).toBe(401);
  });

  it("acknowledges from a button, privately confirms, and dedupes the interaction id", async () => {
    await connect("discord");
    await link(t.fx.users.sam, "discord", "D_SAM");
    const inc = await openIncident();
    const click = component(`fireline:ack:${inc.number}`);
    const res = await discordInteraction(click);
    expect(res.body).toMatchObject({ type: 4, data: { flags: 64, content: `You acknowledged INC-${inc.number}. Escalation has stopped.` } });
    expect((await discordInteraction(click)).body.data.content).toBe(res.body.data.content); // replay
    const again = await discordInteraction(component(`fireline:ack:${inc.number}`));
    expect(again.body.data.content).toMatch(/already acknowledged/);
    expect(await timeline(inc.id, "INCIDENT_ACKNOWLEDGED")).toEqual([{ message: "Acknowledged: via Discord" }]);
  });

  it("supports the /incident command", async () => {
    await connect("discord");
    await link(t.fx.users.sam, "discord", "D_SAM");
    const inc = await openIncident();
    const command = (sub: string) => ({
      id: `cmd-${++clickSeq}`,
      type: 2,
      guild_id: "G_ACME",
      member: { user: { id: "D_SAM", username: "sam" } },
      data: { name: "incident", options: [{ name: sub, type: 1, options: [{ name: "number", value: inc.number }] }] },
    });
    expect((await discordInteraction(command("details"))).body.data.content).toMatch(/Checkout API unavailable/);
    expect((await discordInteraction(command("open"))).body.data.content).toBe(`http://localhost:3000/incidents/${inc.number}`);
    expect((await discordInteraction(command("assign"))).body.data.content).toMatch(/incident commander/);
    const dm = await discordInteraction({ ...command("ack"), guild_id: undefined });
    expect(dm.body.data.content).toMatch(/in a server/);
  });

  it("is off (404) when the server has no Discord app configured", async () => {
    const plain = createApp(t.deps);
    expect((await request(plain).post("/api/v1/chat/discord/interactions").send({ type: 1 })).status).toBe(404);
  });
});
