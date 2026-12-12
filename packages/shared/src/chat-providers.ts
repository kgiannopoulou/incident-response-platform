import { parseCredentialsKey } from "./crypto";
import type { ChatProvider, DiscordMessage, SlackMessage } from "./chat";

// Server-only HTTP clients for the Slack Web API and the Discord REST API —
// just the calls Fireline makes. `fetch` and the base URLs are injectable so
// tests (and a local mock) can stand in for the providers.

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type ChatConfig = {
  // AES-256-GCM key for chat_integrations.credentials; without it chat
  // integrations can't be connected or used.
  credentialsKey: Buffer | null;
  slack: { clientId: string; clientSecret: string; signingSecret: string } | null;
  discord: { applicationId: string; clientSecret: string; publicKey: string; botToken: string } | null;
  fetch: FetchLike;
  slackApiUrl: string;
  discordApiUrl: string;
  // Host Slack response_url callbacks must use (hooks.slack.com; a local mock
  // can override it with SLACK_RESPONSE_HOST).
  slackResponseHost?: string;
};

export function chatConfigFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: FetchLike = fetch): ChatConfig {
  const slack =
    env.SLACK_CLIENT_ID && env.SLACK_CLIENT_SECRET && env.SLACK_SIGNING_SECRET
      ? { clientId: env.SLACK_CLIENT_ID, clientSecret: env.SLACK_CLIENT_SECRET, signingSecret: env.SLACK_SIGNING_SECRET }
      : null;
  const discord =
    env.DISCORD_APPLICATION_ID && env.DISCORD_CLIENT_SECRET && env.DISCORD_PUBLIC_KEY && env.DISCORD_BOT_TOKEN
      ? {
          applicationId: env.DISCORD_APPLICATION_ID,
          clientSecret: env.DISCORD_CLIENT_SECRET,
          publicKey: env.DISCORD_PUBLIC_KEY,
          botToken: env.DISCORD_BOT_TOKEN,
        }
      : null;
  return {
    credentialsKey: parseCredentialsKey(env.CHAT_CREDENTIALS_KEY || undefined),
    slack,
    discord,
    fetch: fetchImpl,
    slackApiUrl: (env.SLACK_API_URL || "https://slack.com/api").replace(/\/$/, ""),
    discordApiUrl: (env.DISCORD_API_URL || "https://discord.com/api/v10").replace(/\/$/, ""),
    slackResponseHost: env.SLACK_RESPONSE_HOST || "hooks.slack.com",
  };
}

export const chatProviderConfigured = (config: ChatConfig | undefined, provider: ChatProvider) =>
  Boolean(config?.credentialsKey && config[provider]);

// What went wrong, in terms of what to do about it:
//   reconnect: credentials or permissions are gone (revoked, uninstalled,
//              expired, bot kicked); retrying can't help, an admin must reinstall
//   channel:   the channel is gone or unreachable; pick another one
//   retry:     transient (5xx, network, rate limit); try again later
//   permanent: our request was wrong; don't retry
export type ChatErrorKind = "reconnect" | "channel" | "retry" | "permanent";

export class ChatProviderError extends Error {
  constructor(
    message: string,
    public kind: ChatErrorKind,
    public code: string,
    public retryAfterSeconds: number | null = null
  ) {
    super(message);
  }
}

const SLACK_RECONNECT = new Set([
  "token_revoked",
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_expired",
  "missing_scope",
  "no_permission",
  "team_access_not_granted",
  "app_uninstalled",
  "invalid_refresh_token",
]);
const SLACK_CHANNEL = new Set(["channel_not_found", "is_archived", "not_in_channel"]);

export function classifySlackError(code: string): ChatErrorKind {
  if (SLACK_RECONNECT.has(code)) return "reconnect";
  if (SLACK_CHANNEL.has(code)) return "channel";
  if (code === "ratelimited" || code === "internal_error" || code === "fatal_error" || code === "service_unavailable") return "retry";
  return "permanent";
}

const SLACK_ERROR_TEXT: Record<string, string> = {
  token_revoked: "The Slack token was revoked (app uninstalled or access removed). Reconnect the workspace.",
  invalid_auth: "Slack rejected the token. Reconnect the workspace.",
  account_inactive: "The Slack workspace or app account is inactive. Reconnect the workspace.",
  token_expired: "The Slack token expired and could not be refreshed. Reconnect the workspace.",
  invalid_refresh_token: "The Slack refresh token is no longer valid. Reconnect the workspace.",
  missing_scope: "The Slack app is missing a permission it needs. Reconnect the workspace to grant it.",
  channel_not_found: "The Slack channel no longer exists or the app can't see it. Pick another channel.",
  is_archived: "The Slack channel is archived. Pick another channel.",
  not_in_channel: "The Slack app isn't in that private channel. Invite it (/invite @Fireline) or pick another channel.",
};

async function readRetryAfter(res: Response) {
  const header = Number(res.headers.get("retry-after"));
  return Number.isFinite(header) && header > 0 ? header : null;
}

// ---------------------------------------------------------------------------
// Slack
// ---------------------------------------------------------------------------

export type SlackCredentials = {
  botToken: string;
  // Token rotation (optional in Slack app settings): access tokens expire
  // after 12 h and are refreshed with the refresh token.
  refreshToken?: string;
  expiresAt?: string; // ISO
};

export class SlackClient {
  constructor(private config: Pick<ChatConfig, "fetch" | "slackApiUrl" | "slack">) {}

  private async call<T>(method: string, token: string | null, body: Record<string, unknown>, form = false): Promise<T> {
    let res: Response;
    try {
      res = await this.config.fetch(`${this.config.slackApiUrl}/${method}`, {
        method: "POST",
        headers: {
          "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new ChatProviderError(`Slack unreachable: ${(err as Error).message}`, "retry", "network");
    }
    if (res.status === 429) {
      throw new ChatProviderError("Slack rate limit", "retry", "ratelimited", await readRetryAfter(res));
    }
    if (res.status >= 500) throw new ChatProviderError(`Slack answered HTTP ${res.status}`, "retry", `http_${res.status}`);
    const json = (await res.json().catch(() => ({ ok: false, error: `http_${res.status}` }))) as { ok: boolean; error?: string } & T;
    if (!json.ok) {
      const code = json.error ?? "unknown_error";
      throw new ChatProviderError(SLACK_ERROR_TEXT[code] ?? `Slack error: ${code}`, classifySlackError(code), code);
    }
    return json;
  }

  postMessage(token: string, channel: string, message: SlackMessage, threadTs?: string) {
    return this.call<{ ts: string; channel: string }>("chat.postMessage", token, {
      channel,
      ...message,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      unfurl_links: false,
    });
  }

  updateMessage(token: string, channel: string, ts: string, message: SlackMessage) {
    return this.call<{ ts: string }>("chat.update", token, { channel, ts, ...message });
  }

  async listChannels(token: string) {
    const out: { id: string; name: string; isPrivate: boolean }[] = [];
    let cursor = "";
    for (let page = 0; page < 5; page++) {
      const res = await this.call<{
        channels: { id: string; name: string; is_private: boolean; is_archived: boolean }[];
        response_metadata?: { next_cursor?: string };
      }>("conversations.list", token, { types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) }, true);
      for (const c of res.channels) if (!c.is_archived) out.push({ id: c.id, name: c.name, isPrivate: c.is_private });
      cursor = res.response_metadata?.next_cursor ?? "";
      if (!cursor) break;
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // OAuth v2 code exchange (install) and token refresh (rotation).
  exchangeCode(code: string, redirectUri: string) {
    const app = this.requireApp();
    return this.call<SlackOAuthResponse>("oauth.v2.access", null, { client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: redirectUri }, true);
  }

  refresh(refreshToken: string) {
    const app = this.requireApp();
    return this.call<SlackOAuthResponse>(
      "oauth.v2.access",
      null,
      { client_id: app.clientId, client_secret: app.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken },
      true
    );
  }

  revoke(token: string) {
    return this.call<{ revoked: boolean }>("auth.revoke", token, {}, true);
  }

  // Interaction replies (ephemeral "Acknowledged INC-4" etc.) go to the
  // response_url Slack sent with the click; no token needed.
  async respond(responseUrl: string, body: Record<string, unknown>) {
    const res = await this.config.fetch(responseUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2_500),
    });
    await res.body?.cancel();
    return res.status;
  }

  private requireApp() {
    if (!this.config.slack) throw new ChatProviderError("Slack is not configured", "permanent", "not_configured");
    return this.config.slack;
  }
}

export type SlackOAuthResponse = {
  access_token: string;
  token_type: string;
  scope: string;
  bot_user_id?: string;
  team?: { id: string; name: string } | null;
  enterprise?: { id: string; name: string } | null;
  incoming_webhook?: { channel: string; channel_id: string };
  refresh_token?: string;
  expires_in?: number;
};

// Only https://hooks.slack.com/… response URLs are called back (the URL comes
// from the request body; the signature proves Slack sent it, but a fixed
// host keeps this from ever becoming a request-forgery primitive).
export function isSlackResponseUrl(url: string, allowedHost = "hooks.slack.com") {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === allowedHost;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Discord
// ---------------------------------------------------------------------------

export type DiscordCredentials = {
  // The OAuth grant from the install. Messages are sent with the
  // application's bot token (DISCORD_BOT_TOKEN), which belongs to the app,
  // not to one server; the grant is kept to revoke it on disconnect.
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
};

// Discord JSON error codes that mean "we lost access".
const DISCORD_RECONNECT_CODES = new Set([50001 /* Missing Access */, 50013 /* Missing Permissions */, 10004 /* Unknown Guild */]);
const DISCORD_CHANNEL_CODES = new Set([10003 /* Unknown Channel */]);

export class DiscordClient {
  constructor(private config: Pick<ChatConfig, "fetch" | "discordApiUrl" | "discord">) {}

  private async call<T>(method: string, path: string, body?: unknown, auth: "bot" | { basic: string } | null = "bot", form = false): Promise<T> {
    const headers: Record<string, string> = {};
    if (auth === "bot") headers.Authorization = `Bot ${this.requireApp().botToken}`;
    else if (auth) headers.Authorization = `Basic ${auth.basic}`;
    if (body !== undefined) headers["Content-Type"] = form ? "application/x-www-form-urlencoded" : "application/json";
    let res: Response;
    try {
      res = await this.config.fetch(`${this.config.discordApiUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      throw new ChatProviderError(`Discord unreachable: ${(err as Error).message}`, "retry", "network");
    }
    if (res.status === 204) return undefined as T;
    const json = (await res.json().catch(() => ({}))) as { code?: number; message?: string; retry_after?: number } & T;
    if (res.ok) return json;
    if (res.status === 429) {
      throw new ChatProviderError("Discord rate limit", "retry", "ratelimited", json.retry_after ? Math.ceil(json.retry_after) : await readRetryAfter(res));
    }
    if (res.status >= 500) throw new ChatProviderError(`Discord answered HTTP ${res.status}`, "retry", `http_${res.status}`);
    const code = json.code ?? 0;
    const tag = code ? `discord:${code}` : `http_${res.status}`;
    if (res.status === 401) throw new ChatProviderError("Discord rejected the bot token. Check DISCORD_BOT_TOKEN, then reconnect.", "reconnect", tag);
    if (DISCORD_RECONNECT_CODES.has(code)) {
      throw new ChatProviderError(
        `Discord: ${json.message ?? "missing access"}. The bot was removed or lost a permission it needs (View Channel, Send Messages, Embed Links); reinstall it or fix the channel's permissions.`,
        "reconnect",
        tag
      );
    }
    if (DISCORD_CHANNEL_CODES.has(code)) throw new ChatProviderError("The Discord channel no longer exists. Pick another channel.", "channel", tag);
    throw new ChatProviderError(`Discord error ${res.status}${json.message ? `: ${json.message}` : ""}`, "permanent", tag);
  }

  createMessage(channelId: string, message: DiscordMessage) {
    return this.call<{ id: string }>("POST", `/channels/${encodeURIComponent(channelId)}/messages`, message);
  }

  editMessage(channelId: string, messageId: string, message: DiscordMessage) {
    const { message_reference: _ignored, ...rest } = message;
    return this.call<{ id: string }>("PATCH", `/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`, rest);
  }

  async listChannels(guildId: string) {
    const channels = await this.call<{ id: string; name: string; type: number; position: number }[]>("GET", `/guilds/${encodeURIComponent(guildId)}/channels`);
    // 0 = text, 5 = announcement.
    return channels
      .filter((c) => c.type === 0 || c.type === 5)
      .sort((a, b) => a.position - b.position)
      .map((c) => ({ id: c.id, name: c.name, isPrivate: false }));
  }

  exchangeCode(code: string, redirectUri: string) {
    const app = this.requireApp();
    return this.call<DiscordOAuthResponse>(
      "POST",
      "/oauth2/token",
      { grant_type: "authorization_code", code, redirect_uri: redirectUri },
      { basic: Buffer.from(`${app.applicationId}:${app.clientSecret}`).toString("base64") },
      true
    );
  }

  revokeToken(token: string) {
    const app = this.requireApp();
    return this.call<void>("POST", "/oauth2/token/revoke", { token, token_type_hint: "access_token" }, {
      basic: Buffer.from(`${app.applicationId}:${app.clientSecret}`).toString("base64"),
    }, true);
  }

  // Disconnect: the bot leaves the server.
  leaveGuild(guildId: string) {
    return this.call<void>("DELETE", `/users/@me/guilds/${encodeURIComponent(guildId)}`);
  }

  private requireApp() {
    if (!this.config.discord) throw new ChatProviderError("Discord is not configured", "permanent", "not_configured");
    return this.config.discord;
  }
}

export type DiscordOAuthResponse = {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope: string;
  guild?: { id: string; name: string };
};
