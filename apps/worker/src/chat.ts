import { UnrecoverableError } from "bullmq";
import { chatIncidentSnapshot, markChatIntegrationProblem, slackAccessToken, type ChatIntegrationRow } from "@irp/database";
import {
  chatEventLine,
  renderDiscordCard,
  renderDiscordReply,
  renderSlackCard,
  renderSlackReply,
  type ChatIncident,
  type ChatNotificationPayload,
} from "@irp/shared";
import { ChatProviderError, DiscordClient, SlackClient, type ChatConfig } from "@irp/shared/chat-providers";
import type { WorkerContext } from "./context";
import { claimLease } from "./delivery";

// Delivers one chat_notifications row to Slack or Discord.
//
//   incident.triggered   posts the incident card (buttons: Acknowledge,
//                        Assign to me, View details, Open in Fireline) and
//                        remembers it in chat_incident_messages
//   any later event      replies under the card ("Acknowledged by Sam") and
//                        edits the card to the incident's current state, so
//                        the buttons that no longer apply disappear
//
// Failure handling follows webhooks (webhooks.ts): the row is the source of
// truth, a lease stops two workers sending it at once, transient errors
// (5xx, network, 429) are rethrown for BullMQ to retry with backoff and the
// last failure is dead-lettered. Errors retrying can't fix — revoked or
// expired credentials, a removed bot or permission, a deleted channel — fail
// the row at once and flag the integration for an admin (needs_reconnect /
// channel_unavailable); later events skip it until it is fixed.

type Row = {
  id: number;
  status: string;
  event: ChatNotificationPayload["event"];
  payload: ChatNotificationPayload;
  incident_id: number | null;
  integration: ChatIntegrationRow;
};

export async function deliverChatNotification(ctx: WorkerContext, notificationId: number, isFinalAttempt = true) {
  const { rows } = await ctx.pool.query<Row>(
    `SELECT n.id, n.status, n.event, n.payload, n.incident_id, row_to_json(c.*) AS integration
     FROM chat_notifications n JOIN chat_integrations c ON c.id = n.integration_id
     WHERE n.id = $1`,
    [notificationId]
  );
  const n = rows[0];
  if (!n || n.status !== "queued") return "skipped" as const;
  if (!(await claimLease(ctx, "chat_notifications", notificationId))) return "skipped" as const;

  const integration = n.integration;
  const skip = async (reason: string) => {
    await ctx.pool.query(`UPDATE chat_notifications SET status = 'skipped', last_error = $2, delivering_until = NULL WHERE id = $1`, [
      notificationId,
      reason,
    ]);
    return "skipped" as const;
  };
  // Tests are sent even to a disabled integration; incident events aren't.
  if (n.event !== "test" && !integration.enabled) return skip("Integration disabled");
  if (integration.status !== "active") return skip(`Integration needs attention: ${integration.status_reason ?? integration.status}`);
  if (!integration.channel_id) return skip("No channel selected");
  const config = ctx.chat;
  if (!config?.credentialsKey || !config[integration.provider]) return fail(ctx, n, new ChatProviderError(`${integration.provider} is not configured on the worker`, "permanent", "not_configured"), true);

  try {
    const messageId = await send(ctx, config, n, integration, integration.channel_id);
    await ctx.pool.query(
      `UPDATE chat_notifications SET status = 'sent', delivered_at = now(), attempts = attempts + 1, last_error = NULL, error_code = NULL,
              delivering_until = NULL, provider_message_id = $2
       WHERE id = $1 AND status = 'queued'`,
      [notificationId, messageId]
    );
    return "sent" as const;
  } catch (err) {
    if (err instanceof WaitForCard) {
      // Not a failure of this row: release it and let BullMQ retry shortly.
      await ctx.pool.query(`UPDATE chat_notifications SET delivering_until = NULL, last_error = $2 WHERE id = $1`, [notificationId, err.message]);
      if (isFinalAttempt) {
        // The card never got posted (its row failed): post this one as a card.
        return deliverAsCard(ctx, config, n, integration, notificationId);
      }
      throw err;
    }
    const providerErr =
      err instanceof ChatProviderError ? err : new ChatProviderError((err as Error).message, "retry", "unexpected");
    return fail(ctx, n, providerErr, isFinalAttempt);
  }
}

class WaitForCard extends Error {}

async function fail(ctx: WorkerContext, n: Row, err: ChatProviderError, isFinalAttempt: boolean): Promise<"disabled" | "failed"> {
  const final = isFinalAttempt || err.kind !== "retry";
  await ctx.pool.query(
    `UPDATE chat_notifications SET attempts = attempts + 1, last_error = $2, error_code = $3, delivering_until = NULL,
            status = CASE WHEN $4 THEN 'failed' ELSE status END
     WHERE id = $1`,
    [n.id, err.message, err.code, final]
  );
  if (err.kind === "reconnect" || err.kind === "channel") {
    await markChatIntegrationProblem(ctx.pool, n.integration.id, err);
    console.warn(`[chat] ${n.integration.provider} ${n.integration.public_id}: ${err.message}`);
    return "disabled"; // like a 410 webhook: an admin must act, retrying won't help
  }
  if (err.kind === "permanent") throw new UnrecoverableError(err.message); // dead-lettered for review
  // Retry after the provider's Retry-After when it gave one (rate limits).
  const retry = new Error(err.retryAfterSeconds ? `${err.message} (retry after ${err.retryAfterSeconds}s)` : err.message);
  throw retry;
}

async function send(ctx: WorkerContext, config: ChatConfig, n: Row, integration: ChatIntegrationRow, channelId: string): Promise<string> {
  if (n.event === "test" || !n.incident_id || !n.payload.incident) {
    const text = `🔔 ${chatEventLine(n.payload)}`;
    return integration.provider === "slack"
      ? (await new SlackClient(config).postMessage(await slackAccessToken(ctx.pool, config, integration), channelId, { text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })).ts
      : (await new DiscordClient(config).createMessage(channelId, { content: text, allowed_mentions: { parse: [] } })).id;
  }

  const { rows: cards } = await ctx.pool.query<{ channel_id: string; message_id: string }>(
    `SELECT channel_id, message_id FROM chat_incident_messages WHERE integration_id = $1 AND incident_id = $2`,
    [integration.id, n.incident_id]
  );
  const card = cards[0];

  if (n.event === "incident.triggered" || !card) {
    if (n.event !== "incident.triggered" && !card) {
      // The card may still be on its way (its row queued, or being retried):
      // wait for it rather than starting a second card.
      const { rows: pending } = await ctx.pool.query(
        `SELECT 1 FROM chat_notifications WHERE integration_id = $1 AND incident_id = $2 AND event = 'incident.triggered'
           AND status = 'queued' AND id < $3`,
        [integration.id, n.incident_id, n.id]
      );
      if (pending.length) throw new WaitForCard("Waiting for the incident card to be posted first");
    }
    if (card) return card.message_id; // triggered event re-sent after the card was stored: nothing new to post
    return postCard(ctx, config, n, integration, channelId);
  }

  // A later event: reply under the card, then refresh the card itself.
  const current = (await chatIncidentSnapshot(ctx.pool, n.incident_id))?.incident ?? n.payload.incident;
  let replyId: string;
  if (integration.provider === "slack") {
    const slack = new SlackClient(config);
    const token = await slackAccessToken(ctx.pool, config, integration);
    replyId = (await slack.postMessage(token, card.channel_id, renderSlackReply(n.payload), card.message_id)).ts;
    await refreshCard(ctx, n, () => slack.updateMessage(token, card.channel_id, card.message_id, renderSlackCard(current, { webOrigin: ctx.webOrigin })));
  } else {
    const discord = new DiscordClient(config);
    replyId = (await discord.createMessage(card.channel_id, renderDiscordReply(n.payload, card.message_id))).id;
    await refreshCard(ctx, n, () => discord.editMessage(card.channel_id, card.message_id, renderDiscordCard(current, { webOrigin: ctx.webOrigin })));
  }
  await ctx.pool.query(`UPDATE chat_incident_messages SET updated_at = now() WHERE integration_id = $1 AND incident_id = $2`, [
    integration.id,
    n.incident_id,
  ]);
  return replyId;
}

// The reply already went out; a card that can't be edited (deleted by
// someone, message too old) must not turn the delivery into a failure that
// would re-send the reply. Lost access still flags the integration.
async function refreshCard(ctx: WorkerContext, n: Row, edit: () => Promise<unknown>) {
  try {
    await edit();
  } catch (err) {
    if (err instanceof ChatProviderError && err.kind === "reconnect") await markChatIntegrationProblem(ctx.pool, n.integration.id, err);
    console.warn(`[chat] couldn't refresh the card for notification ${n.id}: ${(err as Error).message}`);
  }
}

async function postCard(ctx: WorkerContext, config: ChatConfig, n: Row, integration: ChatIntegrationRow, channelId: string) {
  // The card shows the incident as it is now; for a later event posted as
  // the first message (integration added mid-incident) the event is the headline.
  const current: ChatIncident = (await chatIncidentSnapshot(ctx.pool, n.incident_id!))?.incident ?? n.payload.incident!;
  const headline = n.event === "incident.triggered" ? undefined : chatEventLine(n.payload);
  const messageId =
    integration.provider === "slack"
      ? (await new SlackClient(config).postMessage(await slackAccessToken(ctx.pool, config, integration), channelId, renderSlackCard(current, { webOrigin: ctx.webOrigin, headline }))).ts
      : (await new DiscordClient(config).createMessage(channelId, renderDiscordCard(current, { webOrigin: ctx.webOrigin, headline }))).id;
  await ctx.pool.query(
    `INSERT INTO chat_incident_messages (integration_id, incident_id, channel_id, message_id) VALUES ($1, $2, $3, $4)
     ON CONFLICT (integration_id, incident_id) DO NOTHING`,
    [integration.id, n.incident_id, channelId, messageId]
  );
  return messageId;
}

async function deliverAsCard(ctx: WorkerContext, config: ChatConfig, n: Row, integration: ChatIntegrationRow, notificationId: number) {
  try {
    const messageId = await postCard(ctx, config, n, integration, integration.channel_id!);
    await ctx.pool.query(
      `UPDATE chat_notifications SET status = 'sent', delivered_at = now(), attempts = attempts + 1, last_error = NULL,
              delivering_until = NULL, provider_message_id = $2 WHERE id = $1`,
      [notificationId, messageId]
    );
    return "sent" as const;
  } catch (err) {
    const providerErr = err instanceof ChatProviderError ? err : new ChatProviderError((err as Error).message, "retry", "unexpected");
    return fail(ctx, n, providerErr, true);
  }
}
