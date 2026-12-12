-- Slack and Discord: incident notifications in a channel, and acknowledging
-- or joining an incident from the message itself.
--
--   incident event ─► chat_notifications (outbox row, same transaction)
--                         │ worker "chat" queue: retries, leases, dead letter
--                         ▼
--                     Slack chat.postMessage / Discord POST /channels/:id/messages
--                         │ first message of an incident = the "incident card";
--                         │ later events reply under it and refresh the card
--                         ▼
--   button click ─► POST /api/v1/chat/{slack|discord}/interactions
--                     verify signature + timestamp, dedupe the interaction id,
--                     map the chat user to a Fireline user (chat_user_links),
--                     then the same incident actions as the HTTP API
--                     (authorization, state machine, timeline, audit).
--
-- Chat integrations never write incidents themselves.

CREATE TABLE chat_integrations (
  id                SERIAL PRIMARY KEY,
  organization_id   INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  public_id         TEXT NOT NULL UNIQUE CHECK (public_id ~ '^chat_[0-9A-HJKMNP-TV-Z]{26}$'),
  provider          TEXT NOT NULL CHECK (provider IN ('slack', 'discord')),
  -- Slack team id ("T0123…") / Discord guild id (snowflake).
  workspace_id      TEXT NOT NULL CHECK (length(workspace_id) BETWEEN 1 AND 64),
  workspace_name    TEXT NOT NULL DEFAULT '',
  -- Where notifications go. NULL until an admin picks one (Discord installs
  -- don't choose a channel; Slack's install screen does).
  channel_id        TEXT CHECK (length(channel_id) BETWEEN 1 AND 64),
  channel_name      TEXT,
  -- Which incident events are posted (CHAT_EVENTS in packages/shared/src/chat.ts).
  events            TEXT[] NOT NULL CHECK (cardinality(events) > 0),
  -- AES-256-GCM ciphertext of the provider credentials (Slack bot token and,
  -- with token rotation, refresh token + expiry; Discord OAuth grant). Key:
  -- CHAT_CREDENTIALS_KEY, never stored in the database. See
  -- encryptCredentials() in packages/shared/src/crypto.ts.
  credentials       TEXT NOT NULL,
  -- When the access token expires (Slack token rotation); NULL = no expiry.
  credentials_expire_at TIMESTAMPTZ,
  scopes            TEXT[] NOT NULL DEFAULT '{}',
  bot_user_id       TEXT,
  -- active: delivering. needs_reconnect: the provider rejected our
  -- credentials or permissions (revoked, uninstalled, expired, bot removed);
  -- an admin must reinstall. channel_unavailable: the channel was deleted,
  -- archived or made unreachable; pick another one.
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs_reconnect', 'channel_unavailable')),
  status_reason     TEXT,
  enabled           BOOLEAN NOT NULL DEFAULT true,
  installed_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A workspace belongs to one organization: button clicks from it are
  -- resolved to that organization's incidents only.
  UNIQUE (provider, workspace_id)
);
CREATE INDEX chat_integrations_org_idx ON chat_integrations (organization_id, id);

-- Outbox: one row per message to send, written in the transaction of the
-- change it reports, before anything is sent.
CREATE TABLE chat_notifications (
  id                BIGSERIAL PRIMARY KEY,
  integration_id    INTEGER NOT NULL REFERENCES chat_integrations(id) ON DELETE CASCADE,
  organization_id   INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  incident_id       INTEGER REFERENCES incidents(id) ON DELETE CASCADE, -- NULL for "test"
  event             TEXT NOT NULL,
  -- Incident snapshot + event details at the time of the change; the
  -- message is rendered from it, so a retry sends the same thing.
  payload           JSONB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  -- Provider error code ("token_revoked", "discord:50013", "http_503"…).
  error_code        TEXT,
  -- Slack message ts / Discord message id of what was posted.
  provider_message_id TEXT,
  delivering_until  TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at      TIMESTAMPTZ
);
CREATE INDEX chat_notifications_integration_idx ON chat_notifications (integration_id, id DESC);
CREATE INDEX chat_notifications_queued_idx ON chat_notifications (created_at) WHERE status = 'queued';

-- The incident card per channel: later events reply in its thread and edit
-- it to show the current state (live updates).
CREATE TABLE chat_incident_messages (
  integration_id    INTEGER NOT NULL REFERENCES chat_integrations(id) ON DELETE CASCADE,
  incident_id       INTEGER NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  channel_id        TEXT NOT NULL,
  message_id        TEXT NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (integration_id, incident_id)
);

-- Which Fireline user a chat account is. Created only by that Fireline user,
-- signed in, opening a short-lived link Fireline sent privately to the chat
-- account, so clicking a button can't act as someone else.
CREATE TABLE chat_user_links (
  id                SERIAL PRIMARY KEY,
  organization_id   INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL CHECK (provider IN ('slack', 'discord')),
  workspace_id      TEXT NOT NULL,
  provider_user_id  TEXT NOT NULL,
  provider_user_name TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, workspace_id, provider_user_id)
);
CREATE INDEX chat_user_links_user_idx ON chat_user_links (user_id);

-- Every verified interaction (button click, slash command), keyed by the
-- provider's own id for it. A replayed or re-sent request finds its row and
-- gets the stored answer instead of acting again.
CREATE TABLE chat_interactions (
  id                BIGSERIAL PRIMARY KEY,
  provider          TEXT NOT NULL CHECK (provider IN ('slack', 'discord')),
  interaction_id    TEXT NOT NULL,
  integration_id    INTEGER REFERENCES chat_integrations(id) ON DELETE CASCADE,
  organization_id   INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
  action            TEXT NOT NULL,
  incident_number   INTEGER,
  provider_user_id  TEXT,
  user_id           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- done | already_done | not_linked | forbidden | not_found | error
  outcome           TEXT,
  response          JSONB,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, interaction_id)
);
CREATE INDEX chat_interactions_recent ON chat_interactions (received_at);
