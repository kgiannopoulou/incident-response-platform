import { z } from "zod";
import { incidentRef, INCIDENT_SEVERITIES, INCIDENT_SEVERITY_LABEL, type IncidentSeverity, type IncidentStatus } from "./domain";
import { ulid } from "./ids";

// Slack and Discord chat integrations: what is posted, and the buttons on it.
// Browser-safe (the settings page uses the labels); the provider clients,
// signature checks and credential encryption are server-only
// ("@irp/shared/chat-providers", "@irp/shared/crypto").

export const CHAT_PROVIDERS = ["slack", "discord"] as const;
export type ChatProvider = (typeof CHAT_PROVIDERS)[number];
export const CHAT_PROVIDER_LABEL: Record<ChatProvider, string> = { slack: "Slack", discord: "Discord" };

export const CHAT_EVENTS = [
  "incident.triggered",
  "incident.severity_increased",
  "incident.escalated",
  "incident.acknowledged",
  "incident.resolved",
] as const;
export type ChatEvent = (typeof CHAT_EVENTS)[number];
// "Send test" from the settings page; not an incident event.
export type ChatDeliveryEvent = ChatEvent | "test";

export const CHAT_EVENT_LABEL: Record<ChatEvent, string> = {
  "incident.triggered": "New incident",
  "incident.severity_increased": "Severity increase",
  "incident.escalated": "Escalation",
  "incident.acknowledged": "Acknowledgement",
  "incident.resolved": "Resolution",
};

export const newChatIntegrationId = () => `chat_${ulid()}`;
export const CHAT_INTEGRATION_ID_PATTERN = /^chat_[0-9A-HJKMNP-TV-Z]{26}$/;

export const CHAT_INTEGRATION_STATUSES = ["active", "needs_reconnect", "channel_unavailable"] as const;
export type ChatIntegrationStatus = (typeof CHAT_INTEGRATION_STATUSES)[number];

// Lower index = more severe ("sev1" is the worst).
export const isSeverityIncrease = (from: IncidentSeverity, to: IncidentSeverity) =>
  INCIDENT_SEVERITIES.indexOf(to) < INCIDENT_SEVERITIES.indexOf(from);

// --- Settings API ------------------------------------------------------------

const providerId = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "must be a provider id");

export const updateChatIntegrationSchema = z.object({
  channelId: providerId.optional(),
  events: z.array(z.enum(CHAT_EVENTS)).min(1).optional(),
  enabled: z.boolean().optional(),
});

export const chatOAuthCallbackSchema = z.object({
  code: z.string().min(1).max(500),
  state: z.string().min(1).max(1000),
});

export const chatLinkSchema = z.object({ token: z.string().min(1).max(1000) });

// --- Install flows -----------------------------------------------------------

// chat:write + chat:write.public: post to (and edit our own messages in) any
// public channel without inviting the bot first. channels:read / groups:read:
// list channels for the picker. incoming-webhook: Slack's install screen asks
// which channel to post to, so a fresh install works without another step.
export const SLACK_BOT_SCOPES = ["chat:write", "chat:write.public", "channels:read", "groups:read", "incoming-webhook"];

// View Channel, Send Messages, Embed Links, Read Message History.
export const DISCORD_BOT_PERMISSIONS = String((1 << 10) | (1 << 11) | (1 << 14) | (1 << 16));
export const DISCORD_SCOPES = ["bot", "applications.commands"];

export const chatCallbackPath = (provider: ChatProvider) => `/chat-integrations/callback/${provider}`;

export function slackInstallUrl(clientId: string, redirectUri: string, state: string) {
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("scope", SLACK_BOT_SCOPES.join(","));
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

export function discordInstallUrl(applicationId: string, redirectUri: string, state: string) {
  const url = new URL("https://discord.com/oauth2/authorize");
  url.searchParams.set("client_id", applicationId);
  url.searchParams.set("scope", DISCORD_SCOPES.join(" "));
  url.searchParams.set("permissions", DISCORD_BOT_PERMISSIONS);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

// --- Actions -----------------------------------------------------------------

export const CHAT_ACTIONS = ["ack", "assign", "details", "open"] as const;
export type ChatAction = (typeof CHAT_ACTIONS)[number];

// Slack: action_id "fireline_ack", value "42". Discord: custom_id "fireline:ack:42".
export const slackActionId = (action: ChatAction) => `fireline_${action}`;
export const discordCustomId = (action: ChatAction, number: number) => `fireline:${action}:${number}`;

export function parseSlackAction(actionId: string, value: string | undefined): { action: ChatAction; number: number } | null {
  const action = actionId.match(/^fireline_(ack|assign|details|open)$/)?.[1] as ChatAction | undefined;
  const number = Number(value);
  if (!action || !Number.isInteger(number) || number < 1) return null;
  return { action, number };
}

export function parseDiscordCustomId(customId: string): { action: ChatAction; number: number } | null {
  const m = customId.match(/^fireline:(ack|assign|details|open):(\d{1,9})$/);
  if (!m) return null;
  return { action: m[1] as ChatAction, number: Number(m[2]) };
}

// --- Messages ----------------------------------------------------------------

// Snapshot stored on the outbox row (chat_notifications.payload).
export type ChatIncident = {
  number: number;
  title: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  serviceName: string | null;
  escalationLevel: number;
  commanderName: string | null;
  triggeredAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
};

export type ChatNotificationPayload = {
  event: ChatDeliveryEvent;
  incident: ChatIncident | null; // null for "test"
  actor: string | null; // who acknowledged / resolved / escalated / raised severity
  details?: { from?: IncidentSeverity; to?: IncidentSeverity; level?: number };
};

const STATUS_TEXT: Record<IncidentStatus, string> = {
  triggered: "Triggered — not acknowledged",
  acknowledged: "Acknowledged",
  investigating: "Investigating",
  mitigated: "Mitigated",
  resolved: "Resolved",
};

const EVENT_EMOJI: Record<ChatDeliveryEvent, string> = {
  "incident.triggered": "🚨",
  "incident.severity_increased": "⬆️",
  "incident.escalated": "📣",
  "incident.acknowledged": "👀",
  "incident.resolved": "✅",
  test: "🔔",
};

const DISCORD_COLOR: Record<IncidentSeverity | "resolved", number> = {
  sev1: 0xdc2626,
  sev2: 0xea580c,
  sev3: 0xca8a04,
  sev4: 0x2563eb,
  resolved: 0x16a34a,
};

export const incidentUrl = (webOrigin: string, number: number) => `${webOrigin.replace(/\/$/, "")}/incidents/${number}`;

// One line describing the event: "Escalated to level 2 by Sam", …
export function chatEventLine(p: ChatNotificationPayload) {
  const by = p.actor ? ` by ${p.actor}` : "";
  switch (p.event) {
    case "incident.triggered":
      return "New incident";
    case "incident.severity_increased":
      return `Severity raised ${p.details?.from?.toUpperCase() ?? "?"} → ${p.details?.to?.toUpperCase() ?? "?"}${by}`;
    case "incident.escalated":
      return `Escalated to level ${p.details?.level ?? p.incident?.escalationLevel ?? "?"}${by || " (no acknowledgement yet)"}`;
    case "incident.acknowledged":
      return `Acknowledged${by}`;
    case "incident.resolved":
      return `Resolved${by}`;
    case "test":
      return "Test message from Fireline: notifications for this workspace arrive in this channel.";
  }
}

// Text from incidents (titles come from alerts, i.e. from outside) must not
// be able to ping @channel/@everyone or inject links/formatting.
export const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export const escapeDiscord = (s: string) => s.replace(/([\\*_~`|>#[\]])/g, "\\$1").replace(/@/g, "@\u200b");

type SlackBlock = Record<string, unknown>;
export type SlackMessage = { text: string; blocks: SlackBlock[] };

const actionsFor = (status: IncidentStatus | undefined) => ({
  ack: status === "triggered",
  assign: status !== undefined && status !== "resolved",
});

// The incident card: header, facts, and buttons for what can still be done.
// Rendered from the current state each time it is posted or refreshed.
export function renderSlackCard(incident: ChatIncident, opts: { webOrigin: string; headline?: string }): SlackMessage {
  const ref = incidentRef(incident.number);
  const url = incidentUrl(opts.webOrigin, incident.number);
  const resolved = incident.status === "resolved";
  const emoji = resolved ? "✅" : incident.status === "triggered" ? "🚨" : "👀";
  const text = `${emoji} ${ref} ${incident.title} — ${INCIDENT_SEVERITY_LABEL[incident.severity]} — ${STATUS_TEXT[incident.status]}`;
  const facts = [
    `*Severity*\n${INCIDENT_SEVERITY_LABEL[incident.severity]}`,
    `*Status*\n${STATUS_TEXT[incident.status]}`,
    `*Service*\n${escapeSlack(incident.serviceName ?? "—")}`,
    `*Commander*\n${escapeSlack(incident.commanderName ?? "nobody yet")}`,
  ];
  const can = actionsFor(incident.status);
  const buttons: SlackBlock[] = [];
  if (can.ack) {
    buttons.push({ type: "button", style: "danger", text: { type: "plain_text", text: "Acknowledge" }, action_id: slackActionId("ack"), value: String(incident.number) });
  }
  if (can.assign) {
    buttons.push({ type: "button", text: { type: "plain_text", text: "Assign to me" }, action_id: slackActionId("assign"), value: String(incident.number) });
  }
  buttons.push(
    { type: "button", text: { type: "plain_text", text: "View details" }, action_id: slackActionId("details"), value: String(incident.number) },
    { type: "button", text: { type: "plain_text", text: "Open in Fireline" }, action_id: slackActionId("open"), value: String(incident.number), url }
  );
  const blocks: SlackBlock[] = [
    { type: "section", text: { type: "mrkdwn", text: `${emoji} *<${url}|${ref}> ${escapeSlack(incident.title)}*` } },
    { type: "section", fields: facts.map((t) => ({ type: "mrkdwn", text: t })) },
  ];
  if (opts.headline) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: escapeSlack(opts.headline) }] });
  blocks.push({ type: "actions", block_id: `fireline_incident_${incident.number}`, elements: buttons });
  return { text, blocks };
}

// A reply in the incident's thread for a later event.
export function renderSlackReply(p: ChatNotificationPayload): SlackMessage {
  const line = `${EVENT_EMOJI[p.event]} ${chatEventLine(p)}`;
  return { text: line, blocks: [{ type: "section", text: { type: "mrkdwn", text: escapeSlack(line) } }] };
}

export type DiscordMessage = {
  content?: string;
  embeds?: Record<string, unknown>[];
  components?: Record<string, unknown>[];
  // Never let incident text ping anyone.
  allowed_mentions: { parse: [] };
  message_reference?: { message_id: string; fail_if_not_exists: false };
};

export function renderDiscordCard(incident: ChatIncident, opts: { webOrigin: string; headline?: string }): DiscordMessage {
  const ref = incidentRef(incident.number);
  const url = incidentUrl(opts.webOrigin, incident.number);
  const resolved = incident.status === "resolved";
  const can = actionsFor(incident.status);
  const buttons: Record<string, unknown>[] = [];
  // Button styles: 1 primary, 2 secondary, 4 danger, 5 link.
  if (can.ack) buttons.push({ type: 2, style: 4, label: "Acknowledge", custom_id: discordCustomId("ack", incident.number) });
  if (can.assign) buttons.push({ type: 2, style: 2, label: "Assign to me", custom_id: discordCustomId("assign", incident.number) });
  buttons.push(
    { type: 2, style: 2, label: "View details", custom_id: discordCustomId("details", incident.number) },
    { type: 2, style: 5, label: "Open in Fireline", url }
  );
  return {
    embeds: [
      {
        title: `${ref} ${incident.title}`.slice(0, 256),
        url,
        color: DISCORD_COLOR[resolved ? "resolved" : incident.severity],
        fields: [
          { name: "Severity", value: INCIDENT_SEVERITY_LABEL[incident.severity], inline: true },
          { name: "Status", value: STATUS_TEXT[incident.status], inline: true },
          { name: "Service", value: escapeDiscord(incident.serviceName ?? "—"), inline: true },
          { name: "Commander", value: escapeDiscord(incident.commanderName ?? "nobody yet"), inline: true },
        ],
        ...(opts.headline ? { footer: { text: opts.headline } } : {}),
        timestamp: incident.triggeredAt,
      },
    ],
    components: [{ type: 1, components: buttons }],
    allowed_mentions: { parse: [] },
  };
}

export function renderDiscordReply(p: ChatNotificationPayload, replyTo: string): DiscordMessage {
  return {
    content: `${EVENT_EMOJI[p.event]} ${escapeDiscord(chatEventLine(p))}`,
    allowed_mentions: { parse: [] },
    message_reference: { message_id: replyTo, fail_if_not_exists: false },
  };
}

// Plain-text incident details for "View details" (ephemeral reply).
export type ChatIncidentDetails = ChatIncident & {
  responders: { name: string; role: string }[];
  recent: { message: string; at: string }[];
};

export function incidentDetailsText(d: ChatIncidentDetails, webOrigin: string, escape: (s: string) => string) {
  const lines = [
    `${incidentRef(d.number)} ${escape(d.title)}`,
    `Severity: ${INCIDENT_SEVERITY_LABEL[d.severity]} · Status: ${STATUS_TEXT[d.status]} · Escalation level ${d.escalationLevel}`,
    `Service: ${escape(d.serviceName ?? "—")}`,
    `Responders: ${d.responders.length ? d.responders.map((r) => `${escape(r.name)} (${r.role})`).join(", ") : "nobody yet"}`,
  ];
  if (d.recent.length) {
    lines.push("Latest:");
    for (const e of d.recent) lines.push(`• ${e.at.slice(11, 16)} UTC — ${escape(e.message)}`);
  }
  lines.push(incidentUrl(webOrigin, d.number));
  return lines.join("\n");
}
