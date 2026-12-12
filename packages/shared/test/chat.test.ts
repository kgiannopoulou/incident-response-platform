import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  chatEventLine,
  discordCustomId,
  escapeDiscord,
  escapeSlack,
  isSeverityIncrease,
  parseDiscordCustomId,
  parseSlackAction,
  renderDiscordCard,
  renderDiscordReply,
  renderSlackCard,
  renderSlackReply,
  type ChatIncident,
} from "../src/chat";
import { ChatProviderError, classifySlackError, DiscordClient, isSlackResponseUrl, SlackClient } from "../src/chat-providers";
import {
  decryptCredentials,
  encryptCredentials,
  parseCredentialsKey,
  signSlackRequest,
  signToken,
  verifyDiscordSignature,
  verifySlackSignature,
  verifyToken,
} from "../src/crypto";

const incident: ChatIncident = {
  number: 7,
  title: "Checkout API <!channel> down",
  severity: "sev1",
  status: "triggered",
  serviceName: "Checkout API",
  escalationLevel: 1,
  commanderName: null,
  triggeredAt: "2026-12-12T10:00:00.000Z",
  acknowledgedAt: null,
  resolvedAt: null,
};
const web = { webOrigin: "https://fireline.example" };

const buttons = (blocks: Record<string, unknown>[]) =>
  (blocks.find((b) => b.type === "actions")!.elements as { action_id: string; url?: string }[]).map((e) => e.action_id);

describe("chat message templates", () => {
  it("renders the Slack incident card with every action while it is unacknowledged", () => {
    const msg = renderSlackCard(incident, web);
    expect(msg.text).toContain("INC-7");
    expect(buttons(msg.blocks)).toEqual(["fireline_ack", "fireline_assign", "fireline_details", "fireline_open"]);
    const open = (msg.blocks.find((b) => b.type === "actions")!.elements as { url?: string }[])[3];
    expect(open.url).toBe("https://fireline.example/incidents/7");
  });

  it("drops buttons that no longer apply as the incident moves on", () => {
    expect(buttons(renderSlackCard({ ...incident, status: "acknowledged" }, web).blocks)).toEqual(["fireline_assign", "fireline_details", "fireline_open"]);
    expect(buttons(renderSlackCard({ ...incident, status: "resolved" }, web).blocks)).toEqual(["fireline_details", "fireline_open"]);
    const discord = renderDiscordCard({ ...incident, status: "resolved" }, web);
    const ids = (discord.components![0].components as { custom_id?: string; url?: string }[]).map((c) => c.custom_id ?? c.url);
    expect(ids).toEqual(["fireline:details:7", "https://fireline.example/incidents/7"]);
  });

  it("escapes incident text so alert titles can't ping @channel / @everyone", () => {
    const section = JSON.stringify(renderSlackCard(incident, web).blocks[0]);
    expect(section).not.toContain("<!channel>");
    expect(section).toContain("&lt;!channel&gt;");
    expect(escapeSlack("a & <b>")).toBe("a &amp; &lt;b&gt;");
    expect(escapeDiscord("@everyone **x**")).toBe("@​everyone \\*\\*x\\*\\*");
    expect(renderDiscordCard(incident, web).allowed_mentions).toEqual({ parse: [] });
  });

  it("writes one line per event, for the thread replies", () => {
    expect(chatEventLine({ event: "incident.acknowledged", incident, actor: "Sam" })).toBe("Acknowledged by Sam");
    expect(chatEventLine({ event: "incident.severity_increased", incident, actor: null, details: { from: "sev3", to: "sev1" } })).toBe(
      "Severity raised SEV3 → SEV1"
    );
    expect(chatEventLine({ event: "incident.escalated", incident, actor: null, details: { level: 2 } })).toBe(
      "Escalated to level 2 (no acknowledgement yet)"
    );
    expect(renderSlackReply({ event: "incident.resolved", incident, actor: "Alex" }).text).toBe("✅ Resolved by Alex");
    expect(renderDiscordReply({ event: "incident.resolved", incident, actor: "Alex" }, "123").message_reference).toEqual({
      message_id: "123",
      fail_if_not_exists: false,
    });
  });

  it("parses only Fireline's own action ids", () => {
    expect(parseSlackAction("fireline_ack", "12")).toEqual({ action: "ack", number: 12 });
    expect(parseSlackAction("fireline_ack", "x")).toBeNull();
    expect(parseSlackAction("other_ack", "12")).toBeNull();
    expect(parseDiscordCustomId(discordCustomId("assign", 3))).toEqual({ action: "assign", number: 3 });
    expect(parseDiscordCustomId("fireline:delete:3")).toBeNull();
  });

  it("knows which severity changes are increases", () => {
    expect(isSeverityIncrease("sev3", "sev1")).toBe(true);
    expect(isSeverityIncrease("sev1", "sev2")).toBe(false);
  });
});

describe("chat request signatures", () => {
  const secret = "8f742231b10e8888abcd99yyyzzz85a5";
  const body = "payload=%7B%7D";

  it("accepts a correctly signed Slack request and refuses tampering, staleness and missing headers", () => {
    const now = 1_765_000_000;
    const { timestamp, signature } = signSlackRequest(secret, body, now);
    expect(verifySlackSignature(secret, body, timestamp, signature, { now })).toBe("ok");
    expect(verifySlackSignature(secret, body + "x", timestamp, signature, { now })).toBe("invalid");
    expect(verifySlackSignature("other", body, timestamp, signature, { now })).toBe("invalid");
    expect(verifySlackSignature(secret, body, timestamp, signature, { now: now + 301 })).toBe("stale");
    expect(verifySlackSignature(secret, body, undefined, signature, { now })).toBe("missing");
  });

  it("verifies Discord's Ed25519 signatures", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
    const now = 1_765_000_000;
    const json = '{"type":1}';
    const sig = sign(null, Buffer.from(`${now}${json}`), privateKey).toString("hex");
    expect(verifyDiscordSignature(raw, json, String(now), sig, { now })).toBe("ok");
    expect(verifyDiscordSignature(raw, '{"type":2}', String(now), sig, { now })).toBe("invalid");
    expect(verifyDiscordSignature(raw, json, String(now), sig, { now: now + 600 })).toBe("stale");
    expect(verifyDiscordSignature(raw, json, String(now), "zz", { now })).toBe("invalid");
  });
});

describe("chat credentials and tokens", () => {
  const key = parseCredentialsKey(Buffer.alloc(32, 7).toString("base64"))!;

  it("encrypts credentials bound to the integration id", () => {
    const sealed = encryptCredentials(key, "chat_A", { botToken: "xoxb-secret" });
    expect(sealed).not.toContain("xoxb");
    expect(decryptCredentials(key, "chat_A", sealed)).toEqual({ botToken: "xoxb-secret" });
    expect(() => decryptCredentials(key, "chat_B", sealed)).toThrow(); // copied onto another row
    expect(() => decryptCredentials(parseCredentialsKey("ab".repeat(32))!, "chat_A", sealed)).toThrow(); // wrong key
  });

  it("rejects malformed keys", () => {
    expect(parseCredentialsKey(undefined)).toBeNull();
    expect(() => parseCredentialsKey("short")).toThrow(/32 bytes/);
  });

  it("signs short-lived tokens per purpose", () => {
    const t = signToken("s", "chat-link", { u: "U1" }, 60, 1_000_000);
    expect(verifyToken("s", "chat-link", t, 1_000_000)).toMatchObject({ u: "U1" });
    expect(verifyToken("s", "chat-oauth", t, 1_000_000)).toBeNull();
    expect(verifyToken("other", "chat-link", t, 1_000_000)).toBeNull();
    expect(verifyToken("s", "chat-link", t, 1_000_000 + 61_000)).toBeNull();
  });
});

describe("chat provider clients", () => {
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

  it("classifies Slack errors by what to do about them", async () => {
    expect(classifySlackError("token_revoked")).toBe("reconnect");
    expect(classifySlackError("channel_not_found")).toBe("channel");
    expect(classifySlackError("ratelimited")).toBe("retry");
    const slack = (r: Response) => new SlackClient({ fetch: async () => r, slackApiUrl: "https://slack.test/api", slack: null });
    await expect(slack(reply(200, { ok: false, error: "token_revoked" })).postMessage("t", "C1", { text: "x", blocks: [] })).rejects.toMatchObject({
      kind: "reconnect",
      code: "token_revoked",
    });
    await expect(slack(reply(429, {}, { "Retry-After": "30" })).postMessage("t", "C1", { text: "x", blocks: [] })).rejects.toMatchObject({
      kind: "retry",
      retryAfterSeconds: 30,
    });
    await expect(slack(reply(503, {})).postMessage("t", "C1", { text: "x", blocks: [] })).rejects.toMatchObject({ kind: "retry" });
  });

  it("classifies Discord errors", async () => {
    const discord = (r: Response) =>
      new DiscordClient({
        fetch: async () => r,
        discordApiUrl: "https://discord.test/api",
        discord: { applicationId: "1", clientSecret: "s", publicKey: "00", botToken: "b" },
      });
    const msg = { content: "x", allowed_mentions: { parse: [] as [] } };
    await expect(discord(reply(403, { code: 50013, message: "Missing Permissions" })).createMessage("1", msg)).rejects.toMatchObject({ kind: "reconnect" });
    await expect(discord(reply(401, { message: "401: Unauthorized" })).createMessage("1", msg)).rejects.toMatchObject({ kind: "reconnect" });
    await expect(discord(reply(404, { code: 10003 })).createMessage("1", msg)).rejects.toMatchObject({ kind: "channel" });
    const limited = await discord(reply(429, { retry_after: 1.5 })).createMessage("1", msg).catch((e: ChatProviderError) => e);
    expect(limited).toMatchObject({ kind: "retry", retryAfterSeconds: 2 });
  });

  it("only calls back Slack response URLs on hooks.slack.com over https", () => {
    expect(isSlackResponseUrl("https://hooks.slack.com/actions/T1/1/abc")).toBe(true);
    expect(isSlackResponseUrl("http://hooks.slack.com/actions/T1/1/abc")).toBe(false);
    expect(isSlackResponseUrl("https://169.254.169.254/latest")).toBe(false);
  });
});
