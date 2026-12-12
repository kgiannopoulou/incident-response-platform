import { Router, type Request, type Response } from "express";
import {
  CHAT_PROVIDER_LABEL,
  escapeDiscord,
  escapeSlack,
  incidentDetailsText,
  incidentRef,
  incidentUrl,
  InvalidTransitionError,
  parseDiscordCustomId,
  parseSlackAction,
  type ChatAction,
  type ChatIncidentDetails,
  type ChatProvider,
  type Role,
} from "@irp/shared";
import { isSlackResponseUrl, SlackClient } from "@irp/shared/chat-providers";
import { signToken, verifyDiscordSignature, verifySlackSignature } from "@irp/shared/crypto";
import type { Deps } from "../deps";
import { acknowledgeIncident, assignIncidentToSelf, type ActingUser } from "../domain/incident-actions";
import { audit } from "../lib/audit";
import { HttpError } from "../lib/http";

// Slack and Discord interactions: the buttons on incident messages and the
// Discord /incident command.
//
//   POST /chat/slack/interactions     Slack "Interactivity" request URL
//   POST /chat/discord/interactions   Discord "Interactions endpoint URL"
//
// No session: each request proves it came from the provider (Slack HMAC
// signing secret / Discord Ed25519 public key over the raw body, timestamp
// at most 5 minutes old). Then:
//
//   1. The provider's interaction id is claimed in chat_interactions. A
//      replayed or re-sent request (same id) gets the stored answer and
//      changes nothing.
//   2. The workspace (Slack team / Discord guild) names the organization;
//      incidents are looked up in that organization only.
//   3. The chat user must be linked to a Fireline member of that
//      organization; otherwise they get a private link to do so.
//   4. The action runs through the same incident commands as the HTTP API
//      (incident-actions.ts): role checks, state machine, timeline, audit.
//      A second "Acknowledge" (another click, another person) is answered
//      "already acknowledged" without a second state change.

export const LINK_TOKEN_PURPOSE = "chat-link";
const LINK_TTL_SECONDS = 15 * 60;

type Interaction = {
  provider: ChatProvider;
  interactionId: string;
  workspaceId: string;
  providerUserId: string;
  providerUserName: string;
  action: ChatAction;
  number: number;
};

type Outcome = "done" | "already_done" | "not_linked" | "forbidden" | "not_found" | "error";
type Answer = { text: string; outcome: Outcome };

async function incidentDetails(deps: Deps, organizationId: number, number: number): Promise<ChatIncidentDetails | null> {
  const { rows } = await deps.pool.query(
    `SELECT i.id, i.number, i.title, i.severity, i.status, i.escalation_level, i.triggered_at, i.acknowledged_at, i.resolved_at,
            s.name AS service_name, u.name AS commander_name
     FROM incidents i LEFT JOIN services s ON s.id = i.service_id LEFT JOIN users u ON u.id = i.commander_id
     WHERE i.organization_id = $1 AND i.number = $2`,
    [organizationId, number]
  );
  const i = rows[0];
  if (!i) return null;
  const [responders, recent] = await Promise.all([
    deps.pool.query(
      `SELECT u.name, r.role FROM incident_responders r JOIN users u ON u.id = r.user_id WHERE r.incident_id = $1
       ORDER BY array_position(ARRAY['commander', 'responder', 'observer'], r.role), r.joined_at`,
      [i.id]
    ),
    deps.pool.query(`SELECT message, created_at FROM timeline_events WHERE incident_id = $1 ORDER BY id DESC LIMIT 5`, [i.id]),
  ]);
  return {
    number: i.number,
    title: i.title,
    severity: i.severity,
    status: i.status,
    serviceName: i.service_name,
    escalationLevel: i.escalation_level,
    commanderName: i.commander_name,
    triggeredAt: i.triggered_at.toISOString(),
    acknowledgedAt: i.acknowledged_at?.toISOString() ?? null,
    resolvedAt: i.resolved_at?.toISOString() ?? null,
    responders: responders.rows.map((r) => ({ name: r.name, role: r.role })),
    recent: recent.rows.reverse().map((e) => ({ message: e.message, at: e.created_at.toISOString() })),
  };
}

async function runInteraction(deps: Deps, it: Interaction): Promise<Answer & { replayed?: boolean }> {
  const escape = it.provider === "slack" ? escapeSlack : escapeDiscord;
  const label = CHAT_PROVIDER_LABEL[it.provider];
  const ref = incidentRef(it.number);

  // 1. Claim the interaction id (replay / duplicate delivery protection).
  const { rows: claimed } = await deps.pool.query<{ id: string }>(
    `INSERT INTO chat_interactions (provider, interaction_id, action, incident_number, provider_user_id)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (provider, interaction_id) DO NOTHING RETURNING id`,
    [it.provider, it.interactionId, it.action, it.number, it.providerUserId]
  );
  if (!claimed[0]) {
    const { rows } = await deps.pool.query<{ response: { text: string } | null; outcome: Outcome | null }>(
      `SELECT response, outcome FROM chat_interactions WHERE provider = $1 AND interaction_id = $2`,
      [it.provider, it.interactionId]
    );
    return { text: rows[0]?.response?.text ?? "Already handling that click…", outcome: rows[0]?.outcome ?? "done", replayed: true };
  }
  const interactionRowId = claimed[0].id;

  let organizationId: number | null = null;
  let integrationId: number | null = null;
  let userId: number | null = null;
  const answer = await (async (): Promise<Answer> => {
    // 2. Which organization this workspace belongs to.
    const { rows: integrations } = await deps.pool.query<{ id: number; organization_id: number; enabled: boolean }>(
      `SELECT id, organization_id, enabled FROM chat_integrations WHERE provider = $1 AND workspace_id = $2`,
      [it.provider, it.workspaceId]
    );
    const integration = integrations[0];
    if (!integration) return { text: `This ${label} workspace isn't connected to Fireline.`, outcome: "not_found" };
    organizationId = integration.organization_id;
    integrationId = integration.id;
    if (!integration.enabled) return { text: `Fireline is turned off for this ${label} workspace.`, outcome: "forbidden" };

    if (it.action === "open") return { text: incidentUrl(deps.webOrigin, it.number), outcome: "done" };

    // 3. Who this is in Fireline (a member of that organization, linked by them).
    const { rows: linked } = await deps.pool.query<{ id: number; name: string; role: Role }>(
      `SELECT u.id, u.name, m.role FROM chat_user_links l
       JOIN users u ON u.id = l.user_id
       JOIN organization_members m ON m.user_id = l.user_id AND m.organization_id = l.organization_id
       WHERE l.provider = $1 AND l.workspace_id = $2 AND l.provider_user_id = $3 AND l.organization_id = $4`,
      [it.provider, it.workspaceId, it.providerUserId, integration.organization_id]
    );
    if (!linked[0]) {
      const token = signToken(
        deps.jwtSecret,
        LINK_TOKEN_PURPOSE,
        { p: it.provider, w: it.workspaceId, u: it.providerUserId, n: it.providerUserName.slice(0, 80) },
        LINK_TTL_SECONDS
      );
      const url = `${deps.webOrigin.replace(/\/$/, "")}/chat-integrations/link?token=${encodeURIComponent(token)}`;
      return {
        text: `Link your ${label} account to Fireline first, then click again. Open this link while signed in to Fireline (valid for 15 minutes, only you can see this message):\n${url}`,
        outcome: "not_linked",
      };
    }
    const user: ActingUser = { id: linked[0].id, name: linked[0].name, role: linked[0].role, organizationId: integration.organization_id };
    userId = user.id;

    // 4. The action, through the shared incident commands.
    if (it.action === "details") {
      const details = await incidentDetails(deps, integration.organization_id, it.number);
      if (!details) return { text: `${ref} not found.`, outcome: "not_found" };
      return { text: incidentDetailsText(details, deps.webOrigin, escape), outcome: "done" };
    }
    try {
      if (it.action === "ack") {
        await acknowledgeIncident(deps, user, it.number, label);
        await audit(deps.pool, {
          organizationId: integration.organization_id,
          actorUserId: user.id,
          action: "chat.acknowledge",
          entityType: "incident",
          details: { number: it.number, provider: it.provider, workspaceId: it.workspaceId, interactionId: it.interactionId },
        });
        return { text: `You acknowledged ${ref}. Escalation has stopped.`, outcome: "done" };
      }
      const { changed, role } = await assignIncidentToSelf(deps, user, it.number);
      if (!changed) return { text: `You're already on ${ref} (${role}).`, outcome: "already_done" };
      await audit(deps.pool, {
        organizationId: integration.organization_id,
        actorUserId: user.id,
        action: "chat.assign",
        entityType: "incident",
        details: { number: it.number, role, provider: it.provider, workspaceId: it.workspaceId, interactionId: it.interactionId },
      });
      return { text: role === "commander" ? `You're now the incident commander of ${ref}.` : `You joined ${ref} as a responder.`, outcome: "done" };
    } catch (err) {
      if (err instanceof InvalidTransitionError) {
        const { rows } = await deps.pool.query<{ status: string; name: string | null }>(
          `SELECT i.status, u.name FROM incidents i LEFT JOIN users u ON u.id = i.commander_id
           WHERE i.organization_id = $1 AND i.number = $2`,
          [integration.organization_id, it.number]
        );
        const by = rows[0]?.name ? ` (commander: ${escape(rows[0].name)})` : "";
        return { text: `${ref} is already ${rows[0]?.status ?? "acknowledged"}${by}. Nothing to do.`, outcome: "already_done" };
      }
      if (err instanceof HttpError) {
        return { text: err.message, outcome: err.status === 404 ? "not_found" : err.status === 403 ? "forbidden" : "error" };
      }
      throw err;
    }
  })().catch((err) => {
    console.error(`[chat] ${it.provider} interaction ${it.interactionId} failed:`, err);
    return { text: "Fireline couldn't do that right now. Try again, or use the web app.", outcome: "error" as const };
  });

  await deps.pool.query(
    `UPDATE chat_interactions SET integration_id = $2, organization_id = $3, user_id = $4, outcome = $5, response = $6 WHERE id = $1`,
    [interactionRowId, integrationId, organizationId, userId, answer.outcome, JSON.stringify({ text: answer.text })]
  );
  // A replay of this id gets the same answer; a new click (new id) runs again.
  return answer;
}

const rawBody = (req: Request) => (Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "");

function refuse(res: Response, status: number, error: string) {
  res.status(status).json({ error });
}

export function chatInteractionsRouter(deps: Deps) {
  const router = Router();

  router.post("/slack/interactions", async (req, res) => {
    const slack = deps.chat?.slack;
    if (!slack) return refuse(res, 404, "Slack is not configured");
    const body = rawBody(req);
    const check = verifySlackSignature(slack.signingSecret, body, req.get("x-slack-request-timestamp"), req.get("x-slack-signature"));
    if (check !== "ok") return refuse(res, 401, check === "stale" ? "Request timestamp outside the 5-minute window" : "Invalid Slack signature");

    let payload: {
      type?: string;
      team?: { id?: string };
      user?: { id?: string; username?: string; name?: string };
      actions?: { action_id?: string; value?: string; action_ts?: string }[];
      trigger_id?: string;
      response_url?: string;
    };
    try {
      payload = JSON.parse(new URLSearchParams(body).get("payload") ?? "");
    } catch {
      return refuse(res, 400, "Expected a form field 'payload' with JSON");
    }
    const action = payload.actions?.[0];
    const parsed = payload.type === "block_actions" && action?.action_id ? parseSlackAction(action.action_id, action.value) : null;
    if (!parsed || !payload.team?.id || !payload.user?.id) return res.status(200).end(); // not ours: acknowledge, do nothing
    // "Open in Fireline" is a link button; Slack still reports the click.
    if (parsed.action === "open") return res.status(200).end();

    const answer = await runInteraction(deps, {
      provider: "slack",
      interactionId: payload.trigger_id ?? `${payload.team.id}:${payload.user.id}:${action!.action_ts}`,
      workspaceId: payload.team.id,
      providerUserId: payload.user.id,
      providerUserName: payload.user.name ?? payload.user.username ?? "",
      ...parsed,
    });
    // The reply is private to the clicker. Live card updates come from the
    // outbox (the acknowledgement queued a chat notification).
    if (payload.response_url && isSlackResponseUrl(payload.response_url, deps.chat?.slackResponseHost)) {
      await new SlackClient(deps.chat!)
        .respond(payload.response_url, { response_type: "ephemeral", replace_original: false, text: answer.text })
        .catch((err) => console.error(`[chat] Slack response_url failed: ${(err as Error).message}`));
    }
    res.status(200).end();
  });

  router.post("/discord/interactions", async (req, res) => {
    const discord = deps.chat?.discord;
    if (!discord) return refuse(res, 404, "Discord is not configured");
    const body = rawBody(req);
    const check = verifyDiscordSignature(discord.publicKey, body, req.get("x-signature-timestamp"), req.get("x-signature-ed25519"));
    if (check !== "ok") return refuse(res, 401, check === "stale" ? "Request timestamp outside the 5-minute window" : "Invalid request signature");

    let payload: {
      id?: string;
      type?: number;
      guild_id?: string;
      member?: { user?: { id?: string; username?: string; global_name?: string } };
      data?: { custom_id?: string; name?: string; options?: { name: string; type: number; options?: { name: string; value: unknown }[] }[] };
    };
    try {
      payload = JSON.parse(body);
    } catch {
      return refuse(res, 400, "Expected JSON");
    }
    if (payload.type === 1) return res.json({ type: 1 }); // PING (endpoint verification)

    const reply = (content: string) => res.json({ type: 4, data: { content: content.slice(0, 2000), flags: 64, allowed_mentions: { parse: [] } } });

    let parsed: { action: ChatAction; number: number } | null = null;
    if (payload.type === 3 && payload.data?.custom_id) parsed = parseDiscordCustomId(payload.data.custom_id);
    if (payload.type === 2 && payload.data?.name === "incident") {
      // /incident ack|assign|details|open number:<n>
      const sub = payload.data.options?.[0];
      const number = Number(sub?.options?.find((o) => o.name === "number")?.value);
      if (sub && ["ack", "assign", "details", "open"].includes(sub.name) && Number.isInteger(number) && number > 0) {
        parsed = { action: sub.name as ChatAction, number };
      }
    }
    if (!parsed) return reply("Unknown command.");
    const user = payload.member?.user;
    if (!payload.guild_id || !user?.id || !payload.id) return reply("Use Fireline commands in a server where Fireline is installed.");

    const answer = await runInteraction(deps, {
      provider: "discord",
      interactionId: payload.id,
      workspaceId: payload.guild_id,
      providerUserId: user.id,
      providerUserName: user.global_name ?? user.username ?? "",
      ...parsed,
    });
    reply(answer.text);
  });

  return router;
}
