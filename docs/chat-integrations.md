# Slack and Discord

Fireline posts incidents to a Slack or Discord channel, and responders can acknowledge them, take them
or read their details from the message, without opening the web app.

```
incident event (API or worker transaction)
   │  queueChatEvent(): one chat_notifications row per connected channel  ← saved before anything is sent
   ▼  COMMIT, then a BullMQ job on the "chat" queue
worker ── Slack chat.postMessage / Discord POST /channels/:id/messages
   │      first message of an incident = the incident card (buttons)
   │      later events reply under the card and edit it to the current state
   ▼      5 attempts, 3 s → 48 s backoff → dead-letter queue (System page: retry / discard)

button click ── POST /api/v1/chat/{slack|discord}/interactions
   │  1. verify the signature over the raw body; timestamp ≤ 5 min old
   │  2. claim the interaction id (replay / duplicate protection)
   │  3. workspace → organization; chat user → linked Fireline member
   ▼  4. the same incident command as POST /incidents/:number/acknowledge
        (role checks, state machine, row lock, timeline, audit log)
```

Chat code never writes to incidents. `apps/api/src/domain/incident-actions.ts` holds the commands; the
HTTP route and both chat providers call them.

## What gets posted

| Event | When | In the channel |
| --- | --- | --- |
| New incident | an incident opens | The **incident card**: title, severity, status, service, commander. Buttons: **Acknowledge**, **Assign to me**, **View details**, **Open in Fireline** |
| Severity increase | a person or a grouped alert makes it worse (SEV3 → SEV1); decreases aren't posted | reply: "⬆️ Severity raised SEV3 → SEV1 by Alex" |
| Escalation | the next policy step is paged (automatically, by the acknowledgement timeout, or *Escalate*) | reply: "📣 Escalated to level 2 (no acknowledgement yet)" |
| Acknowledgement | someone acknowledges, from chat or the web app | reply: "👀 Acknowledged by Sam" |
| Resolution | the incident is resolved | reply: "✅ Resolved by Alex" |

Each reply also **edits the card** to the incident's current state, so buttons that no longer apply
disappear (no *Acknowledge* once acknowledged; only *View details* and *Open* once resolved). Slack
replies go in the card's thread; Discord replies reference the card.

The templates are in `packages/shared/src/chat.ts`. Incident text (titles come from alerts, so from
outside) is escaped: Slack's `<!channel>`-style control sequences and Discord markdown can't be
injected, and Discord messages are sent with `allowed_mentions: { parse: [] }`, so an alert titled
"@everyone" pings nobody.

Admins choose per workspace which of the five events are posted.

## Buttons and commands

| Action | Slack | Discord | What happens |
| --- | --- | --- | --- |
| Acknowledge | button | button, `/incident ack number:142` | `acknowledgeIncident()`; timeline: "Acknowledged: via Slack" |
| Assign to me | button | button, `/incident assign number:142` | commander if nobody leads yet, otherwise responder (`setResponderRole()`) |
| View details | button | button, `/incident details number:142` | status, responders, last five timeline events, link (only the clicker sees it) |
| Open in Fireline | link button | link button, `/incident open number:142` | the incident page |

Answers are private: Slack ephemeral messages (via the click's `response_url`), Discord ephemeral
responses (flag 64). The shared channel only changes through the card and its replies.

### Who is clicking: linked accounts

A chat user ID is not a Fireline identity. The first time someone clicks, Fireline answers privately:

> Link your Slack account to Fireline first, then click again. Open this link while signed in to Fireline …

The link carries a signed token (HMAC, 15 minutes) naming the provider, workspace and chat user.
Opening it while signed in and confirming creates `chat_user_links(provider, workspace, chat user) →
Fireline user`. Only the person who received the private message has the link, and only a member of
the organization the workspace is connected to can use it (anyone else gets `403`). From then on
their clicks act as them, with their role. Observers still can't acknowledge, and the audit log
shows their name. Members manage their links on the Chat Integrations page.

### Duplicate clicks, replays and races

- **Same request twice** (a replay, or a provider re-sending): the provider's interaction id (Slack
  `trigger_id`, Discord interaction `id`) is unique in `chat_interactions`; the second copy gets the
  stored answer and changes nothing.
- **Many clicks** (impatient double-click, two people at once): each click is a new interaction, but
  the incident row is locked and the state machine allows `triggered → acknowledged` once. The others
  are told "INC-142 is already acknowledged (commander: Sam). Nothing to do." Result: one timeline
  entry, one audit row, one chat notification (tested with five concurrent clicks from two people).
- **Assign twice**: "You're already on INC-142 (commander)."

## Setting up Slack

1. Create an app at <https://api.slack.com/apps>.
2. **OAuth & Permissions**: redirect URL `${WEB_ORIGIN}/chat-integrations/callback/slack`; bot scopes
   `chat:write`, `chat:write.public`, `channels:read`, `groups:read`, `incoming-webhook`.
   (`chat:write.public` posts to public channels without inviting the bot; private channels need
   `/invite @YourApp`. `incoming-webhook` makes Slack's install screen ask for a channel.)
3. **Interactivity & Shortcuts**: on, request URL `https://<api host>/api/v1/chat/slack/interactions`.
4. Optional: **token rotation**. Fireline stores the refresh token and refreshes the bot token a
   minute before it expires.
5. Set `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` and `CHAT_CREDENTIALS_KEY`, then
   restart the API and the worker.
6. Chat Integrations → **Add to Slack** → pick a channel → Allow.

## Setting up Discord

1. Create an application at <https://discord.com/developers/applications> and add a bot.
2. **OAuth2**: redirect `${WEB_ORIGIN}/chat-integrations/callback/discord`.
3. **General information → Interactions endpoint URL**: `https://<api host>/api/v1/chat/discord/interactions`
   (Discord verifies it immediately with a signed PING, so the API must already be configured).
4. Set `DISCORD_APPLICATION_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN` and
   `CHAT_CREDENTIALS_KEY`; then `npm run discord:commands` registers `/incident`.
5. Chat Integrations → **Add bot to Discord** → choose the server. The bot asks for View Channel,
   Send Messages, Embed Links and Read Message History (`permissions=84992`).
6. Pick the notification channel on the Chat Integrations page (Discord's install doesn't choose one).

Both redirects land on the **web app**, not the API: the session cookie is `SameSite=Strict` and is
not sent on a redirect from slack.com / discord.com. The callback page then posts `{ code, state }` to
the API with a normal same-site request. The OAuth `state` is signed, expires after 10 minutes, is
bound to the admin and organization that started the install, and works once (Redis `SET NX`).

## Credentials

| | Stored | Used for |
| --- | --- | --- |
| Slack | bot token (+ refresh token and expiry with rotation) | every Web API call for that workspace |
| Discord | the install's OAuth grant | revoked on disconnect. Messages use the application's bot token (`DISCORD_BOT_TOKEN`), which belongs to the app, not to a server |

`chat_integrations.credentials` is AES-256-GCM ciphertext (`v1.<iv>.<tag>.<ciphertext>`). The key is
`CHAT_CREDENTIALS_KEY` (32 bytes, base64 or hex), which only exists in the environment. The
integration's public id is the additional authenticated data, so a ciphertext copied onto another
row doesn't decrypt. Credentials never appear in API responses or logs. **Disconnect** revokes them
at the provider (Slack `auth.revoke`; Discord: the bot leaves the server and the grant is revoked)
and deletes the row and its account links.

## When things go wrong

| Situation | Detected by | What Fireline does |
| --- | --- | --- |
| App uninstalled / token revoked (`token_revoked`, `invalid_auth`, `account_inactive`) | the next API call | row `failed`, **no retries**; integration `needs_reconnect` with the reason; later events skip it; banner + *Reconnect* button |
| Slack token expired (rotation) | `expiresAt` before the call | refresh, re-encrypt, send. If the refresh is refused (`invalid_refresh_token`): `needs_reconnect` |
| Bot kicked / permission removed (Discord `50001`, `50013`, `401`) | the call | as revoked, with what permission to fix |
| Channel deleted / archived / bot not in a private channel | the call | `channel_unavailable`; picking a new channel clears it |
| Provider outage, 5xx, network, `429` | the call | the row stays `queued`, BullMQ retries 5× with backoff, then the row is `failed` and the job dead-lettered (retry from the System page) |
| Malformed request (Slack `invalid_blocks`, Discord 400) | the call | `failed`, dead-lettered at once (`UnrecoverableError`): retrying won't help, a developer should look |
| A reply is ready before its card was posted | missing `chat_incident_messages` row with the card still queued | waits (retry). If the card never makes it, the last attempt posts a new card with the event as headline |
| The card was deleted in chat | editing it fails | the reply was already sent; logged, not retried |
| Two workers pick up the same row | delivery lease (`delivering_until`) + `status = 'queued'` check | sent once |
| The job was lost (Redis flushed, API crashed after COMMIT) | the sweeper (10 s) | queued rows older than 30 s are re-enqueued; the job id dedupes |
| The admin paused the integration while rows were queued | the worker | rows `skipped` ("Integration disabled") |

## Organization isolation

- `UNIQUE (provider, workspace_id)`: a Slack workspace or Discord server is connected to one
  organization. Installing it for a second one is refused (`409`).
- An interaction is resolved to the workspace's organization, and the incident is looked up by
  number **in that organization only**. Org B's `INC-1` named from Org A's workspace is "not found".
- A link only counts in the workspace's organization; a member of another org can't create one (`403`).
- Fan-out selects integrations of the incident's own organization; settings routes are
  tenant-scoped (another org's integration id is `404`); dead letters carry the organization.

## API

| | |
| --- | --- |
| `GET /chat-integrations` | providers configured?, connected workspaces (no credentials), my linked accounts |
| `POST /chat-integrations/{slack\|discord}/install` | admin: install URL with signed state |
| `POST /chat-integrations/{slack\|discord}/callback` | admin: `{ code, state }` → integration (`201`, or `200` on reconnect) |
| `GET /chat-integrations/:id/channels` | admin: channels the bot can see |
| `PATCH /chat-integrations/:id` | admin: `{ channelId?, events?, enabled? }`, channel validated against the provider |
| `POST /chat-integrations/:id/test` | admin: queue a test message (`202`) |
| `GET /chat-integrations/:id/deliveries` | admin: last 100 messages with status, attempts, error code |
| `DELETE /chat-integrations/:id` | admin: revoke + disconnect |
| `POST /chat-integrations/links` · `DELETE /chat-integrations/links/:id` | link / unlink my chat account |
| `POST /chat/slack/interactions` · `POST /chat/discord/interactions` | provider-signed interaction endpoints |

## Tests

- `packages/shared/test/chat.test.ts`: templates (buttons per status, escaping, mention
  suppression), Slack HMAC and Discord Ed25519 verification (tampering, staleness), AES-GCM sealing
  (wrong key, swapped rows), signed tokens, provider error classification.
- `apps/api/test/chat.test.ts`: OAuth install (state bound to admin, single use, encrypted at rest),
  workspace owned by another org, channel validation, revoked token on channel listing, disconnect;
  outbox rows per org; unsigned / stale requests; account linking across orgs; acknowledgement through
  the normal command (timeline, audit, live update queued); replay + five concurrent clicks →
  one acknowledgement; observer refused; assign; isolation; Discord ping, buttons, `/incident`.
- `apps/worker/test/chat.test.ts`: card + thread reply + card refresh (Slack and Discord), worker
  escalations, revoked token, lost Discord permission, deleted channel, expired token refreshed,
  refresh refused, 503 / 429 retries then failure, malformed request dead-lettered, lease, card
  ordering, paused integration, tenant fan-out, sweeper.

Provider APIs are faked at the `fetch` boundary (`ChatConfig.fetch`). A real Slack workspace and
Discord server were not part of the automated tests.
