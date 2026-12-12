import { randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import { markChatIntegrationProblem, readChatCredentials, sealChatCredentials, slackAccessToken, type ChatIntegrationRow } from "@irp/database";
import {
  CHAT_EVENTS,
  CHAT_PROVIDERS,
  chatCallbackPath,
  chatJobOptions,
  chatLinkSchema,
  chatOAuthCallbackSchema,
  discordInstallUrl,
  newChatIntegrationId,
  slackInstallUrl,
  updateChatIntegrationSchema,
  type ChatNotificationPayload,
  type ChatProvider,
} from "@irp/shared";
import {
  chatProviderConfigured,
  ChatProviderError,
  DiscordClient,
  SlackClient,
  type DiscordCredentials,
  type SlackCredentials,
} from "@irp/shared/chat-providers";
import { signToken, verifyToken } from "@irp/shared/crypto";
import type { Deps } from "../deps";
import { audit } from "../lib/audit";
import { requireAdmin } from "../lib/auth";
import { HttpError, notFound, parseId } from "../lib/http";
import { LINK_TOKEN_PURPOSE } from "./chat";

// Chat Integrations settings (session). Admins connect workspaces and pick
// channels; every member links their own chat account.
//
//   GET    /                          providers configured?, connected workspaces, my linked accounts
//   POST   /:provider/install         admin: the provider's install URL (OAuth state bound to this admin)
//   POST   /:provider/callback        admin: finish the install with the code the provider redirected back with
//   GET    /:id/channels              admin: channels the bot can post to
//   PATCH  /:id                       admin: channel, events, enabled
//   POST   /:id/test                  admin: queue a test message
//   GET    /:id/deliveries            admin: the last 100 messages and what happened
//   DELETE /:id                       admin: revoke credentials and disconnect
//   POST   /links                     link my chat account (token from the chat message)
//   DELETE /links/:id                 unlink one of my chat accounts
//
// Install flow (both providers):
//
//   admin ─► POST /slack/install ─► { url } ─► slack.com/oauth/v2/authorize?state=<signed, 10 min, single use>
//        ◄─ redirect to WEB_ORIGIN/chat-integrations/callback/slack?code&state
//   web page ─► POST /slack/callback { code, state } (same admin's session)
//        ─► oauth.v2.access ─► bot token encrypted into chat_integrations
//
// The redirect lands on the web app rather than the API because the session
// cookie is SameSite=Strict and isn't sent on a cross-site redirect; the
// page's own request to the API is same-site and carries it.

const STATE_PURPOSE = "chat-oauth";
const STATE_TTL_SECONDS = 10 * 60;

const providerParam = (req: Request): ChatProvider => {
  const p = req.params.provider as ChatProvider;
  if (!CHAT_PROVIDERS.includes(p)) throw notFound("Chat provider");
  return p;
};

const redirectUri = (deps: Deps, provider: ChatProvider) => `${deps.webOrigin.replace(/\/$/, "")}${chatCallbackPath(provider)}`;

// Safe to show: never the credentials.
const PUBLIC_COLUMNS = `c.id, c.public_id, c.provider, c.workspace_id, c.workspace_name, c.channel_id, c.channel_name, c.events,
  c.scopes, c.status, c.status_reason, c.enabled, c.credentials_expire_at, c.created_at, c.updated_at, u.name AS installed_by_name`;

export function chatIntegrationsRouter(deps: Deps) {
  const router = Router();
  const chat = () => {
    if (!deps.chat) throw new HttpError(404, "Chat integrations are not configured on this server");
    return deps.chat;
  };
  const requireProvider = (provider: ChatProvider) => {
    if (!chatProviderConfigured(deps.chat, provider)) {
      throw new HttpError(409, `${provider === "slack" ? "Slack" : "Discord"} isn't configured on this server (see docs/chat-integrations.md)`);
    }
    return chat();
  };

  async function ownIntegration(req: Request) {
    const { rows } = await deps.pool.query<ChatIntegrationRow>(`SELECT * FROM chat_integrations WHERE id = $1 AND organization_id = $2`, [
      parseId(req.params.id, "Chat integration"),
      req.user!.organizationId,
    ]);
    if (!rows[0]) throw notFound("Chat integration");
    return rows[0];
  }

  router.get("/", async (req, res) => {
    const orgId = req.user!.organizationId;
    const [integrations, links] = await Promise.all([
      deps.pool.query(
        `SELECT ${PUBLIC_COLUMNS},
           (SELECT json_build_object('status', n.status, 'event', n.event, 'error', n.last_error, 'at', COALESCE(n.delivered_at, n.created_at))
            FROM chat_notifications n WHERE n.integration_id = c.id ORDER BY n.id DESC LIMIT 1) AS last_delivery,
           (SELECT count(*)::int FROM chat_notifications n WHERE n.integration_id = c.id AND n.status = 'failed'
              AND n.created_at > now() - interval '24 hours') AS failures_24h,
           (SELECT count(*)::int FROM chat_user_links l WHERE l.organization_id = c.organization_id
              AND l.provider = c.provider AND l.workspace_id = c.workspace_id) AS linked_users
         FROM chat_integrations c LEFT JOIN users u ON u.id = c.installed_by
         WHERE c.organization_id = $1 ORDER BY c.id`,
        [orgId]
      ),
      deps.pool.query(
        `SELECT l.id, l.provider, l.workspace_id, l.provider_user_id, l.provider_user_name, l.created_at, c.workspace_name
         FROM chat_user_links l LEFT JOIN chat_integrations c ON c.provider = l.provider AND c.workspace_id = l.workspace_id
         WHERE l.user_id = $1 AND l.organization_id = $2 ORDER BY l.id`,
        [req.user!.id, orgId]
      ),
    ]);
    res.json({
      configured: { slack: chatProviderConfigured(deps.chat, "slack"), discord: chatProviderConfigured(deps.chat, "discord") },
      interactionUrls: { slack: "/api/v1/chat/slack/interactions", discord: "/api/v1/chat/discord/interactions" },
      integrations: req.user!.role === "admin" ? integrations.rows : integrations.rows.map(({ status_reason: _r, ...rest }) => rest),
      links: links.rows,
    });
  });

  router.post("/:provider/install", requireAdmin, async (req, res) => {
    const provider = providerParam(req);
    const config = requireProvider(provider);
    const state = signToken(
      deps.jwtSecret,
      STATE_PURPOSE,
      { p: provider, o: req.user!.organizationId, u: req.user!.id, n: randomBytes(12).toString("base64url") },
      STATE_TTL_SECONDS
    );
    const url =
      provider === "slack"
        ? slackInstallUrl(config.slack!.clientId, redirectUri(deps, provider), state)
        : discordInstallUrl(config.discord!.applicationId, redirectUri(deps, provider), state);
    res.json({ url });
  });

  router.post("/:provider/callback", requireAdmin, async (req, res) => {
    const provider = providerParam(req);
    const config = requireProvider(provider);
    const { code, state } = chatOAuthCallbackSchema.parse(req.body);
    const claims = verifyToken<{ p: string; o: number; u: number; n: string }>(deps.jwtSecret, STATE_PURPOSE, state);
    // Bound to the admin who started it, in this organization, for this
    // provider, and usable once: a leaked or replayed callback URL is useless.
    if (!claims || claims.p !== provider || claims.o !== req.user!.organizationId || claims.u !== req.user!.id) {
      throw new HttpError(400, "The install link expired or was started by someone else. Start again from Chat Integrations.");
    }
    const fresh = await deps.redis.set(`irp:chat-oauth:${claims.n}`, "1", "EX", STATE_TTL_SECONDS, "NX");
    if (fresh !== "OK") throw new HttpError(400, "This install was already completed. Start again from Chat Integrations.");

    let workspace: { id: string; name: string };
    let channel: { id: string; name: string } | null = null;
    let credentials: SlackCredentials | DiscordCredentials;
    let expiresAt: string | undefined;
    let scopes: string[];
    let botUserId: string | null = null;
    try {
      if (provider === "slack") {
        const grant = await new SlackClient(config).exchangeCode(code, redirectUri(deps, provider));
        if (!grant.team?.id) throw new HttpError(400, "Enterprise Grid org-wide installs aren't supported; install into a workspace");
        workspace = { id: grant.team.id, name: grant.team.name };
        if (grant.incoming_webhook?.channel_id) {
          channel = { id: grant.incoming_webhook.channel_id, name: grant.incoming_webhook.channel.replace(/^#/, "") };
        }
        expiresAt = grant.expires_in ? new Date(Date.now() + grant.expires_in * 1000).toISOString() : undefined;
        credentials = { botToken: grant.access_token, refreshToken: grant.refresh_token, expiresAt };
        scopes = grant.scope.split(",").filter(Boolean);
        botUserId = grant.bot_user_id ?? null;
      } else {
        const grant = await new DiscordClient(config).exchangeCode(code, redirectUri(deps, provider));
        if (!grant.guild?.id) throw new HttpError(400, "Discord didn't say which server the bot was added to; add it to a server");
        workspace = { id: grant.guild.id, name: grant.guild.name };
        expiresAt = grant.expires_in ? new Date(Date.now() + grant.expires_in * 1000).toISOString() : undefined;
        credentials = { accessToken: grant.access_token, refreshToken: grant.refresh_token, expiresAt };
        scopes = grant.scope.split(" ").filter(Boolean);
      }
    } catch (err) {
      if (err instanceof ChatProviderError) throw new HttpError(502, `The provider refused the install: ${err.message}`);
      throw err;
    }

    const { rows: existing } = await deps.pool.query<{ id: number; organization_id: number; public_id: string }>(
      `SELECT id, organization_id, public_id FROM chat_integrations WHERE provider = $1 AND workspace_id = $2`,
      [provider, workspace.id]
    );
    if (existing[0] && existing[0].organization_id !== req.user!.organizationId) {
      throw new HttpError(409, "That workspace is already connected to another Fireline organization");
    }
    // Slack's credentials don't expire with token rotation off; only Slack
    // access tokens are used for sending, so Discord's grant expiry isn't tracked.
    const credentialsExpireAt = provider === "slack" ? (expiresAt ?? null) : null;
    let id: number;
    if (existing[0]) {
      // Reinstall / reconnect: new credentials, healthy again; channel kept
      // unless the install picked a new one.
      id = existing[0].id;
      await deps.pool.query(
        `UPDATE chat_integrations SET workspace_name = $2, credentials = $3, credentials_expire_at = $4, scopes = $5, bot_user_id = $6,
           channel_id = COALESCE($7, channel_id), channel_name = COALESCE($8, channel_name),
           status = 'active', status_reason = NULL, installed_by = $9, updated_at = now()
         WHERE id = $1`,
        [id, workspace.name, sealChatCredentials(config, existing[0].public_id, credentials), credentialsExpireAt, scopes, botUserId, channel?.id ?? null, channel?.name ?? null, req.user!.id]
      );
    } else {
      const publicId = newChatIntegrationId();
      const { rows } = await deps.pool.query<{ id: number }>(
        `INSERT INTO chat_integrations (organization_id, public_id, provider, workspace_id, workspace_name, channel_id, channel_name,
           events, credentials, credentials_expire_at, scopes, bot_user_id, installed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
        [
          req.user!.organizationId,
          publicId,
          provider,
          workspace.id,
          workspace.name,
          channel?.id ?? null,
          channel?.name ?? null,
          [...CHAT_EVENTS],
          sealChatCredentials(config, publicId, credentials),
          credentialsExpireAt,
          scopes,
          botUserId,
          req.user!.id,
        ]
      );
      id = rows[0].id;
    }
    await audit(deps.pool, {
      organizationId: req.user!.organizationId,
      actorUserId: req.user!.id,
      action: existing[0] ? "chat_integration.reconnect" : "chat_integration.connect",
      entityType: "chat_integration",
      entityId: id,
      details: { provider, workspaceId: workspace.id, workspaceName: workspace.name, channel: channel?.name ?? null },
    });
    const { rows } = await deps.pool.query(`SELECT ${PUBLIC_COLUMNS} FROM chat_integrations c LEFT JOIN users u ON u.id = c.installed_by WHERE c.id = $1`, [id]);
    res.status(existing[0] ? 200 : 201).json({ integration: rows[0] });
  });

  router.get("/:id/channels", requireAdmin, async (req, res) => {
    const row = await ownIntegration(req);
    const config = requireProvider(row.provider);
    try {
      const channels =
        row.provider === "slack"
          ? await new SlackClient(config).listChannels(await slackAccessToken(deps.pool, config, row))
          : await new DiscordClient(config).listChannels(row.workspace_id);
      res.json({ channels });
    } catch (err) {
      if (!(err instanceof ChatProviderError)) throw err;
      if (err.kind === "reconnect") await markChatIntegrationProblem(deps.pool, row.id, err);
      throw new HttpError(502, err.message);
    }
  });

  router.patch("/:id", requireAdmin, async (req, res) => {
    const row = await ownIntegration(req);
    const data = updateChatIntegrationSchema.parse(req.body);
    let channelName: string | null = row.channel_name;
    if (data.channelId && data.channelId !== row.channel_id) {
      // Only a channel the bot can actually see in that workspace.
      const config = requireProvider(row.provider);
      let channels: { id: string; name: string }[];
      try {
        channels =
          row.provider === "slack"
            ? await new SlackClient(config).listChannels(await slackAccessToken(deps.pool, config, row))
            : await new DiscordClient(config).listChannels(row.workspace_id);
      } catch (err) {
        if (!(err instanceof ChatProviderError)) throw err;
        if (err.kind === "reconnect") await markChatIntegrationProblem(deps.pool, row.id, err);
        throw new HttpError(502, err.message);
      }
      const picked = channels.find((c) => c.id === data.channelId);
      if (!picked) throw new HttpError(400, "That channel isn't in this workspace, or the bot can't see it");
      channelName = picked.name;
    }
    await deps.pool.query(
      `UPDATE chat_integrations SET
         channel_id = COALESCE($2, channel_id), channel_name = $3, events = COALESCE($4, events), enabled = COALESCE($5, enabled),
         -- a new channel clears a "channel unavailable" problem
         status = CASE WHEN $2::text IS NOT NULL AND status = 'channel_unavailable' THEN 'active' ELSE status END,
         status_reason = CASE WHEN $2::text IS NOT NULL AND status = 'channel_unavailable' THEN NULL ELSE status_reason END,
         updated_at = now()
       WHERE id = $1`,
      [row.id, data.channelId ?? null, channelName, data.events ?? null, data.enabled ?? null]
    );
    const { rows } = await deps.pool.query(`SELECT ${PUBLIC_COLUMNS} FROM chat_integrations c LEFT JOIN users u ON u.id = c.installed_by WHERE c.id = $1`, [row.id]);
    await audit(deps.pool, {
      organizationId: row.organization_id,
      actorUserId: req.user!.id,
      action: "chat_integration.update",
      entityType: "chat_integration",
      entityId: row.id,
      details: { ...data, ...(data.channelId ? { channelName } : {}) },
    });
    res.json({ integration: rows[0] });
  });

  router.post("/:id/test", requireAdmin, async (req, res) => {
    const row = await ownIntegration(req);
    if (!row.channel_id) throw new HttpError(409, "Pick a channel first");
    const payload: ChatNotificationPayload = { event: "test", incident: null, actor: req.user!.name };
    const { rows } = await deps.pool.query<{ id: string }>(
      `INSERT INTO chat_notifications (integration_id, organization_id, event, payload) VALUES ($1, $2, 'test', $3) RETURNING id`,
      [row.id, row.organization_id, JSON.stringify(payload)]
    );
    const id = Number(rows[0].id);
    await deps.queues.chat.add("deliver-chat", { chatNotificationId: id }, chatJobOptions(id));
    res.status(202).json({ notificationId: id });
  });

  router.get("/:id/deliveries", requireAdmin, async (req, res) => {
    const row = await ownIntegration(req);
    const { rows } = await deps.pool.query(
      `SELECT n.id, n.event, n.status, n.attempts, n.last_error, n.error_code, n.provider_message_id, n.created_at, n.delivered_at,
              i.number AS incident_number
       FROM chat_notifications n LEFT JOIN incidents i ON i.id = n.incident_id
       WHERE n.integration_id = $1 ORDER BY n.id DESC LIMIT 100`,
      [row.id]
    );
    res.json({ deliveries: rows });
  });

  // Disconnect: revoke at the provider (best effort — it may already be
  // revoked), then delete the row and with it every stored credential.
  router.delete("/:id", requireAdmin, async (req, res) => {
    const row = await ownIntegration(req);
    if (deps.chat?.credentialsKey && deps.chat[row.provider]) {
      try {
        if (row.provider === "slack") {
          await new SlackClient(deps.chat).revoke(readChatCredentials<SlackCredentials>(deps.chat, row).botToken);
        } else {
          const discord = new DiscordClient(deps.chat);
          await discord.leaveGuild(row.workspace_id);
          await discord.revokeToken(readChatCredentials<DiscordCredentials>(deps.chat, row).accessToken);
        }
      } catch (err) {
        console.warn(`[chat] revoking ${row.provider} credentials for ${row.public_id} failed (deleting anyway): ${(err as Error).message}`);
      }
    }
    await deps.pool.query(`DELETE FROM chat_user_links WHERE organization_id = $1 AND provider = $2 AND workspace_id = $3`, [
      row.organization_id,
      row.provider,
      row.workspace_id,
    ]);
    await deps.pool.query(`DELETE FROM chat_integrations WHERE id = $1`, [row.id]);
    await audit(deps.pool, {
      organizationId: row.organization_id,
      actorUserId: req.user!.id,
      action: "chat_integration.disconnect",
      entityType: "chat_integration",
      entityId: row.id,
      details: { provider: row.provider, workspaceId: row.workspace_id, workspaceName: row.workspace_name },
    });
    res.status(204).end();
  });

  // --- Account links -------------------------------------------------------

  // The token came from a private chat message to that chat account; opening
  // it while signed in proves the same person controls both.
  router.post("/links", async (req, res) => {
    const { token } = chatLinkSchema.parse(req.body);
    const claims = verifyToken<{ p: ChatProvider; w: string; u: string; n: string }>(deps.jwtSecret, LINK_TOKEN_PURPOSE, token);
    if (!claims || !CHAT_PROVIDERS.includes(claims.p)) throw new HttpError(400, "This link expired. Click the button in chat again for a new one.");
    const { rows: integrations } = await deps.pool.query<{ organization_id: number; workspace_name: string }>(
      `SELECT organization_id, workspace_name FROM chat_integrations WHERE provider = $1 AND workspace_id = $2`,
      [claims.p, claims.w]
    );
    if (!integrations[0]) throw notFound("Connected workspace");
    if (integrations[0].organization_id !== req.user!.organizationId) {
      throw new HttpError(403, "That workspace is connected to a different Fireline organization");
    }
    const { rows } = await deps.pool.query(
      `INSERT INTO chat_user_links (organization_id, user_id, provider, workspace_id, provider_user_id, provider_user_name)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (provider, workspace_id, provider_user_id) DO UPDATE
         SET user_id = EXCLUDED.user_id, organization_id = EXCLUDED.organization_id, provider_user_name = EXCLUDED.provider_user_name,
             created_at = now()
       RETURNING id, provider, workspace_id, provider_user_id, provider_user_name, created_at`,
      [req.user!.organizationId, req.user!.id, claims.p, claims.w, claims.u, claims.n ?? ""]
    );
    await audit(deps.pool, {
      organizationId: req.user!.organizationId,
      actorUserId: req.user!.id,
      action: "chat_user.link",
      entityType: "chat_user_link",
      entityId: rows[0].id,
      details: { provider: claims.p, workspaceId: claims.w, providerUserId: claims.u },
    });
    res.status(201).json({ link: { ...rows[0], workspace_name: integrations[0].workspace_name } });
  });

  router.delete("/links/:id", async (req, res) => {
    const { rowCount } = await deps.pool.query(`DELETE FROM chat_user_links WHERE id = $1 AND user_id = $2 AND organization_id = $3`, [
      parseId(req.params.id, "Link"),
      req.user!.id,
      req.user!.organizationId,
    ]);
    if (!rowCount) throw notFound("Link");
    await audit(deps.pool, {
      organizationId: req.user!.organizationId,
      actorUserId: req.user!.id,
      action: "chat_user.unlink",
      entityType: "chat_user_link",
      entityId: Number(req.params.id),
    });
    res.status(204).end();
  });

  return router;
}
