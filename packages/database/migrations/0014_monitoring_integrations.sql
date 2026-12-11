-- Monitoring integrations: Prometheus Alertmanager, Grafana, Sentry and
-- GitHub Actions send their own webhook formats to
--
--   POST /api/v1/integrations/{provider}/{integration id}
--
-- An adapter verifies the request (bearer secret or HMAC signature, per
-- provider), converts each notification into Fireline's alert format and
-- hands it to the same ingestion pipeline as POST /alerts — dedup,
-- maintenance, rules, correlation and paging are not duplicated.
--
--   Alertmanager ─┐                      ┌► normalized alert ─┐
--   Grafana ──────┼─► verify ─► adapter ─┼► normalized alert ─┼─► ingestAlert() ─► incident
--   Sentry ───────┤                      └► …                 │
--   GitHub ───────┘                                           └─► integration_deliveries

CREATE TABLE integrations (
  id               SERIAL PRIMARY KEY,
  organization_id  INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Not secret: it only says which integration a request is for. Part of the
  -- webhook URL because Sentry and GitHub can't send custom auth headers.
  public_id        TEXT NOT NULL UNIQUE CHECK (public_id ~ '^int_[0-9A-HJKMNP-TV-Z]{26}$'),
  provider         TEXT NOT NULL CHECK (provider IN ('prometheus', 'grafana', 'sentry', 'github')),
  name             TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  -- Where alerts go, unless route_by_service is on and the alert names
  -- another service of the same organization (label "service", Sentry
  -- project slug, GitHub repository name).
  service_id       INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  route_by_service BOOLEAN NOT NULL DEFAULT false,
  -- Used when the provider's payload carries no recognisable severity.
  default_severity TEXT NOT NULL DEFAULT 'high' CHECK (default_severity IN ('critical', 'high', 'warning', 'info')),
  -- Provider options, e.g. GitHub {"branches": ["main"]}.
  config           JSONB NOT NULL DEFAULT '{}',
  -- Bearer token / HMAC key. Like webhook signing secrets it can't be stored
  -- hashed: HMAC verification needs the key itself. Shown to the admin once;
  -- for Sentry the admin pastes the client secret Sentry generated.
  secret           TEXT NOT NULL CHECK (length(secret) BETWEEN 16 AND 200),
  secret_rotated_at TIMESTAMPTZ,
  enabled          BOOLEAN NOT NULL DEFAULT true,
  created_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX integrations_org_idx ON integrations (organization_id, id);

-- One row per request that named an existing integration, so the admin can
-- see what arrived and what Fireline did with it. Bodies are not stored
-- (Sentry events carry stack traces and request data). Pruned to the most
-- recent 100 per integration.
CREATE TABLE integration_deliveries (
  id               BIGSERIAL PRIMARY KEY,
  integration_id   INTEGER NOT NULL REFERENCES integrations(id) ON DELETE CASCADE,
  organization_id  INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- The provider's id for the delivery when it sends one (X-GitHub-Delivery,
  -- Sentry Request-ID); a redelivery repeats it.
  delivery_id      TEXT,
  event            TEXT NOT NULL,        -- "workflow_run.completed", "alertmanager.firing", …
  outcome          TEXT NOT NULL CHECK (outcome IN ('accepted', 'ignored', 'rejected', 'failed', 'test')),
  http_status      INTEGER NOT NULL,
  message          TEXT NOT NULL DEFAULT '',
  -- Per normalized alert: { deduplicationKey, action, decision, incidentNumber, replayed }.
  results          JSONB NOT NULL DEFAULT '[]',
  duration_ms      INTEGER,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX integration_deliveries_recent ON integration_deliveries (integration_id, id DESC);

-- Which integration an alert came through (NULL: POST /alerts with an API key).
ALTER TABLE alerts ADD COLUMN integration_id INTEGER REFERENCES integrations(id) ON DELETE SET NULL;
