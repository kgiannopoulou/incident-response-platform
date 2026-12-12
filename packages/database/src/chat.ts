import type pg from "pg";
import type {
  ChatEvent,
  ChatIncident,
  ChatIntegrationStatus,
  ChatNotificationPayload,
  ChatProvider,
  IncidentSeverity,
  IncidentStatus,
} from "@irp/shared";
import { ChatProviderError, SlackClient, type ChatConfig, type SlackCredentials } from "@irp/shared/chat-providers";
import { decryptCredentials, encryptCredentials } from "@irp/shared/crypto";

// Chat fan-out, shared by the API and the worker, like queueWebhookEvent():
// called inside the transaction that made the change, it saves one
// chat_notifications row (an outbox entry) per connected channel that wants
// the event and returns the ids; the caller enqueues delivery jobs after
// COMMIT, and the worker's sweeper re-drives rows whose job was lost.
//
// Only integrations of the incident's own organization that are enabled,
// healthy (status 'active') and have a channel get a row.

export async function chatIncidentSnapshot(db: Pick<pg.PoolClient, "query">, incidentId: number) {
  const { rows } = await db.query<{
    organization_id: number;
    number: number;
    title: string;
    severity: IncidentSeverity;
    status: IncidentStatus;
    escalation_level: number;
    triggered_at: Date;
    acknowledged_at: Date | null;
    resolved_at: Date | null;
    service_name: string | null;
    commander_name: string | null;
  }>(
    `SELECT i.organization_id, i.number, i.title, i.severity, i.status, i.escalation_level,
            i.triggered_at, i.acknowledged_at, i.resolved_at, s.name AS service_name, u.name AS commander_name
     FROM incidents i LEFT JOIN services s ON s.id = i.service_id LEFT JOIN users u ON u.id = i.commander_id
     WHERE i.id = $1`,
    [incidentId]
  );
  const i = rows[0];
  if (!i) return null;
  const incident: ChatIncident = {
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
  };
  return { organizationId: i.organization_id, incident };
}

export async function queueChatEvent(
  db: pg.PoolClient,
  event: ChatEvent,
  incidentId: number,
  { actor = null, details }: { actor?: string | null; details?: ChatNotificationPayload["details"] } = {}
): Promise<number[]> {
  const snapshot = await chatIncidentSnapshot(db, incidentId);
  if (!snapshot) return [];
  const payload: ChatNotificationPayload = { event, incident: snapshot.incident, actor, ...(details ? { details } : {}) };
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO chat_notifications (integration_id, organization_id, incident_id, event, payload)
     SELECT c.id, c.organization_id, $2, $3, $4 FROM chat_integrations c
     WHERE c.organization_id = $1 AND c.enabled AND c.status = 'active' AND c.channel_id IS NOT NULL AND $3 = ANY(c.events)
     ORDER BY c.id
     RETURNING id`,
    [snapshot.organizationId, incidentId, event, JSON.stringify(payload)]
  );
  return rows.map((r) => Number(r.id));
}

// --- Integration rows and credentials -----------------------------------------

export type ChatIntegrationRow = {
  id: number;
  organization_id: number;
  public_id: string;
  provider: ChatProvider;
  workspace_id: string;
  workspace_name: string;
  channel_id: string | null;
  channel_name: string | null;
  events: string[];
  credentials: string;
  credentials_expire_at: Date | null;
  scopes: string[];
  bot_user_id: string | null;
  status: ChatIntegrationStatus;
  status_reason: string | null;
  enabled: boolean;
  installed_by: number | null;
  created_at: Date;
  updated_at: Date;
};

export function requireCredentialsKey(config: Pick<ChatConfig, "credentialsKey">) {
  if (!config.credentialsKey) {
    throw new ChatProviderError("CHAT_CREDENTIALS_KEY is not set, so chat credentials can't be decrypted", "permanent", "no_credentials_key");
  }
  return config.credentialsKey;
}

export function readChatCredentials<T>(config: Pick<ChatConfig, "credentialsKey">, row: Pick<ChatIntegrationRow, "public_id" | "credentials">): T {
  try {
    return decryptCredentials<T>(requireCredentialsKey(config), row.public_id, row.credentials);
  } catch (err) {
    if (err instanceof ChatProviderError) throw err;
    // Wrong key (rotated without re-encrypting) or tampered ciphertext.
    throw new ChatProviderError("Stored chat credentials can't be decrypted (CHAT_CREDENTIALS_KEY changed?). Reconnect the workspace.", "reconnect", "undecryptable");
  }
}

export const sealChatCredentials = (config: Pick<ChatConfig, "credentialsKey">, publicId: string, value: unknown) =>
  encryptCredentials(requireCredentialsKey(config), publicId, value);

// Records that the provider refused us. Delivery stops for the integration
// (queueChatEvent skips it) until an admin reconnects or picks a channel.
export async function markChatIntegrationProblem(db: Pick<pg.Pool, "query">, integrationId: number, err: ChatProviderError) {
  const status = err.kind === "reconnect" ? "needs_reconnect" : err.kind === "channel" ? "channel_unavailable" : null;
  if (!status) return;
  await db.query(`UPDATE chat_integrations SET status = $2, status_reason = $3, updated_at = now() WHERE id = $1`, [
    integrationId,
    status,
    err.message,
  ]);
}

// The Slack bot token to use now. With token rotation enabled the access
// token expires (12 h); a minute before that it is refreshed and the new
// credentials are re-encrypted. A refresh that Slack refuses (revoked app,
// invalid refresh token) marks the integration needs_reconnect.
export async function slackAccessToken(db: Pick<pg.Pool, "query">, config: ChatConfig, row: ChatIntegrationRow, now = Date.now()) {
  const creds = readChatCredentials<SlackCredentials>(config, row);
  const expiresAt = creds.expiresAt ? Date.parse(creds.expiresAt) : null;
  if (expiresAt === null || expiresAt - now > 60_000) return creds.botToken;
  if (!creds.refreshToken) {
    throw new ChatProviderError("The Slack token expired and there is no refresh token. Reconnect the workspace.", "reconnect", "token_expired");
  }
  const refreshed = await new SlackClient(config).refresh(creds.refreshToken);
  const next: SlackCredentials = {
    botToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token ?? creds.refreshToken,
    expiresAt: refreshed.expires_in ? new Date(now + refreshed.expires_in * 1000).toISOString() : undefined,
  };
  await db.query(`UPDATE chat_integrations SET credentials = $2, credentials_expire_at = $3, updated_at = now() WHERE id = $1`, [
    row.id,
    sealChatCredentials(config, row.public_id, next),
    next.expiresAt ?? null,
  ]);
  return next.botToken;
}
