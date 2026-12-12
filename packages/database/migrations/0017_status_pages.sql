-- Public status pages (docs/status-pages.md).
--
-- A status page is a deliberately separate, public view of an organization's
-- health. Nothing on it is derived from the internal incident dashboard
-- unless someone chose to publish it:
--
--   status_pages                 the page: slug, name, logo, published or not
--   status_page_services         which services appear, under which public name
--   status_page_incidents        public incident / maintenance posts (own title,
--                                own impact; optionally linked to an internal incident)
--   status_page_incident_services  which public services a post affects
--   status_page_updates          the dated messages under a post
--                                ("Investigating", "Identified", ...)
--   status_page_subscribers      email subscribers (double opt-in)
--   status_page_emails           outbox of subscriber emails (confirmation,
--                                update), delivered by the worker with the
--                                same lease / retry / dead-letter rules as pages

CREATE TABLE status_pages (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- Globally unique: the public URL is /status/<slug>.
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$'),
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  -- Raster logos only (PNG / JPEG / WebP, checked by magic bytes in the API):
  -- an SVG can carry script.
  logo BYTEA CHECK (logo IS NULL OR octet_length(logo) <= 65536),
  logo_type TEXT CHECK (logo_type IN ('image/png', 'image/jpeg', 'image/webp')),
  support_url TEXT, -- optional "Contact support" link, https only
  -- Off until an admin publishes it: an unpublished page is a 404 to the public.
  published BOOLEAN NOT NULL DEFAULT false,
  -- Derive each public service's current state from its open internal
  -- incidents (severity + state; never their titles or details). When off,
  -- only published incidents and maintenance change what the page shows.
  auto_status BOOLEAN NOT NULL DEFAULT true,
  subscriptions_enabled BOOLEAN NOT NULL DEFAULT true,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((logo IS NULL) = (logo_type IS NULL))
);
CREATE INDEX status_pages_org_idx ON status_pages (organization_id);

-- Services shown on a page, in order. display_name is what the public sees
-- ("Payments"), so internal names ("pg-primary-eu1") never have to.
-- The API only accepts services of the page's own organization.
CREATE TABLE status_page_services (
  id SERIAL PRIMARY KEY,
  status_page_id INTEGER NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
  service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 200),
  position INTEGER NOT NULL DEFAULT 0,
  UNIQUE (status_page_id, service_id)
);
CREATE INDEX status_page_services_service_idx ON status_page_services (service_id);

-- A public incident or maintenance window. Its title, impact and messages
-- are written for customers; the internal incident it may be linked to is
-- never exposed (no number, title, notes, responders).
CREATE TABLE status_page_incidents (
  id SERIAL PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE, -- spi_<ULID>, the only id the public API shows
  status_page_id INTEGER NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('incident', 'maintenance')),
  incident_id INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  impact TEXT NOT NULL CHECK (impact IN ('degraded_performance', 'partial_outage', 'major_outage', 'under_maintenance')),
  status TEXT NOT NULL,
  scheduled_start TIMESTAMPTZ,
  scheduled_end TIMESTAMPTZ,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (kind = 'incident' AND status IN ('investigating', 'identified', 'monitoring', 'resolved')
      AND impact <> 'under_maintenance')
    OR (kind = 'maintenance' AND status IN ('scheduled', 'in_progress', 'completed', 'cancelled')
      AND impact = 'under_maintenance'
      AND scheduled_start IS NOT NULL AND scheduled_end > scheduled_start)
  )
);
CREATE INDEX status_page_incidents_page_idx ON status_page_incidents (status_page_id, started_at DESC);
-- An internal incident is published at most once per page.
CREATE UNIQUE INDEX status_page_incidents_link_idx ON status_page_incidents (status_page_id, incident_id)
  WHERE incident_id IS NOT NULL;
-- The worker starts / completes maintenance windows on schedule.
CREATE INDEX status_page_maintenance_due_idx ON status_page_incidents (scheduled_start, scheduled_end)
  WHERE kind = 'maintenance' AND status IN ('scheduled', 'in_progress');

CREATE TABLE status_page_incident_services (
  status_page_incident_id INTEGER NOT NULL REFERENCES status_page_incidents(id) ON DELETE CASCADE,
  status_page_service_id INTEGER NOT NULL REFERENCES status_page_services(id) ON DELETE CASCADE,
  PRIMARY KEY (status_page_incident_id, status_page_service_id)
);
CREATE INDEX status_page_incident_services_service_idx ON status_page_incident_services (status_page_service_id);

-- The messages under a post. created_by is for the internal audit trail
-- only; the public API never returns who wrote an update.
CREATE TABLE status_page_updates (
  id SERIAL PRIMARY KEY,
  status_page_incident_id INTEGER NOT NULL REFERENCES status_page_incidents(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 5000),
  notified BOOLEAN NOT NULL DEFAULT false, -- subscribers were emailed
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, -- NULL = automatic (maintenance schedule)
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX status_page_updates_incident_idx ON status_page_updates (status_page_incident_id, created_at);

-- Email subscribers. Double opt-in: only confirmed, not-unsubscribed
-- addresses get update emails. Confirm / unsubscribe links carry an HMAC
-- token naming the subscriber row (no token is stored).
CREATE TABLE status_page_subscribers (
  id SERIAL PRIMARY KEY,
  status_page_id INTEGER NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
  email TEXT NOT NULL CHECK (char_length(email) <= 254),
  confirmed_at TIMESTAMPTZ,
  unsubscribed_at TIMESTAMPTZ,
  -- Last confirmation email: re-subscribing can't be used to flood an inbox.
  confirmation_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX status_page_subscribers_email_idx ON status_page_subscribers (status_page_id, lower(email));

-- Outbox: one row per email, written in the same transaction as the
-- subscription or update that causes it, delivered by the worker.
CREATE TABLE status_page_emails (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  subscriber_id INTEGER NOT NULL REFERENCES status_page_subscribers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('confirm', 'update')),
  status_page_update_id INTEGER REFERENCES status_page_updates(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  provider_message_id TEXT,
  delivering_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  CHECK ((kind = 'update') = (status_page_update_id IS NOT NULL))
);
-- Fan-out is idempotent: one email per subscriber per update.
CREATE UNIQUE INDEX status_page_emails_update_idx ON status_page_emails (subscriber_id, status_page_update_id)
  WHERE status_page_update_id IS NOT NULL;
CREATE INDEX status_page_emails_queued_idx ON status_page_emails (created_at) WHERE status = 'queued';

ALTER TABLE timeline_events DROP CONSTRAINT timeline_events_event_type_check;
ALTER TABLE timeline_events ADD CONSTRAINT timeline_events_event_type_check CHECK (event_type IN (
  'INCIDENT_CREATED', 'ALERT_ATTACHED', 'ALERT_RESOLVED', 'NOTIFICATION_SENT', 'INCIDENT_ESCALATED',
  'ACK_TIMEOUT', 'INCIDENT_ACKNOWLEDGED', 'STATUS_CHANGED', 'SEVERITY_CHANGED', 'RESPONDER_ADDED',
  'COMMANDER_ASSIGNED', 'RESPONDER_ROLE_CHANGED', 'RESPONDER_REMOVED',
  'NOTE_ADDED', 'INCIDENT_RESOLVED', 'INCIDENT_REOPENED', 'POSTMORTEM_GENERATED', 'POSTMORTEM_PUBLISHED',
  'STATUS_PAGE_UPDATED'
));
