# Monitoring integrations

Prometheus Alertmanager, Grafana Alerting, Sentry and GitHub Actions can send alerts to Fireline
in their own webhook formats. Fireline turns them into ordinary alerts: no new ingestion system and
no second way to open an incident.

```
Alertmanager ─┐                                      ┌─ alert ─┐
Grafana ──────┤  POST /api/v1/integrations/          ├─ alert ─┤
Sentry ───────┼─► {provider}/{integration id} ─► adapter        ├─► ingestAlert() ─► dedup · maintenance ·
GitHub ───────┘   1 find the integration      (verify, parse,   │    rules · correlation · incident · paging
                  2 enabled?                   normalize)        │
                  3 secret / HMAC signature                      └─► integration_deliveries (what happened)
                  4 JSON + the provider's schema
```

`ingestAlert()` is the function behind `POST /api/v1/alerts`. The integration layer only does what
is different for each provider: authentication and format. Deduplication, idempotency, maintenance
windows, alert rules, correlation, the incident state machine, escalation and notifications all
come from the existing pipeline.

## The common alert format

Each adapter (`apps/api/src/integrations/*.ts`) turns a provider notification into zero or more
`NormalizedAlert`s (`packages/shared/src/integrations.ts`):

| Field | Meaning |
| --- | --- |
| `service` | A service slug the payload names (label `service`, Sentry project slug, GitHub repository name). It is only used when the integration has **route by service** on and the slug belongs to the same organization. Otherwise the alert goes to the integration's configured service. |
| `title`, `description` | Text for people. Long values are shortened to the alert API's limits (500 / 5000) instead of being rejected. |
| `severity` | `critical` / `high` / `warning` / `info`, mapped from the provider's own words (`fatal`, `error`, `warn`, `P1`, `sev2`, …). When there is none, the integration's default severity is used. |
| `source` | `prometheus`, `grafana`, `sentry`, `github-actions` |
| `deduplicationKey` | Groups repeats into one incident and links a resolution to the alert it resolves (see below). |
| `metadata` | Labels, annotations, links (runbook, dashboard, Sentry issue, workflow run), commit, release, environment. The integration id is added automatically. |
| `action` | `trigger` or `resolve` |
| `idempotencyKey` | Optional. When the adapter gives none, one is built from the provider's delivery id. |

The result is then checked with `alertPayloadSchema`, the same schema that validates a
`POST /alerts` body.

## Providers

| Provider | Authentication | Turns into a trigger | Turns into a resolve | Deduplication key |
| --- | --- | --- | --- | --- |
| **Prometheus Alertmanager** | `Authorization: Bearer <secret>` (Alertmanager can't sign requests) | each `firing` alert in the group | each `resolved` alert (`send_resolved: true`) | `prometheus:<fingerprint>`, or the `dedup_key` label |
| **Grafana Alerting** | HMAC-SHA256 of `timestamp:body` in `X-Grafana-Alerting-Signature` with `X-Grafana-Alerting-Timestamp` (±5 min), HMAC of the body alone, or a Bearer secret | each `firing` alert | each `resolved` alert | `grafana:<fingerprint>`, or `dedup_key` |
| **Sentry** | HMAC-SHA256 of the body in `Sentry-Hook-Signature`, with the internal integration's client secret | issue `created` / `unresolved` (regression), `event_alert`, `error`, metric alert `critical` / `warning` | issue `resolved`, metric alert `resolved` | `sentry:issue:<id>` (issue, event and error notifications for one issue share it); `sentry:metric:<rule id>` |
| **GitHub Actions** | `X-Hub-Signature-256: sha256=<HMAC>` with the webhook secret | `workflow_run` completed with `failure` / `timed_out` / `startup_failure` | the next `success` of that workflow on that branch | `github:<repo>:<workflow id>:<branch>` |

Anything valid that needs no page (GitHub `ping`, a cancelled run, a feature branch, Sentry
`assigned`) gets `200` with `"status": "ignored"` and a reason, and is shown in the delivery log.
GitHub only watches the repository's default branch unless the integration lists branches, and can
be limited to named workflows.

## Responses

| Situation | Status | Provider behaviour |
| --- | --- | --- |
| Unknown provider or integration id (or an id used with the wrong provider) | `404` | — |
| Integration disabled | `403` | logged as *rejected* |
| Missing or wrong secret / signature, stale Grafana timestamp | `401` | logged; counts toward the per-IP lock-out (`429` after 20 per minute, like API keys) |
| Body is not JSON | `400` *Malformed JSON body* | checked **after** the signature, so unauthenticated callers learn nothing |
| JSON is not the provider's format | `400` with the first problems | |
| Valid, nothing to do | `200` `ignored` | |
| Alerts ingested | `202` `accepted`, with each alert's decision and incident number | |
| Postgres unavailable | `503` + `Retry-After: 5` | providers retry; logged as *failed* |

## Duplicates, retries and redeliveries

- **The same alert again** (Alertmanager's `repeat_interval`, a second Sentry event for an issue, a
  second failed run) goes through normal deduplication. It joins the open incident (`grouped`)
  and does not open a new one. After the incident is resolved, a repeat opens a new incident, as
  a recurrence should.
- **The same delivery again** (GitHub *Redeliver*, Sentry retrying a request with the same
  `Request-ID`): the delivery id becomes the alert's `Idempotency-Key`, so the stored response is
  replayed (`"replayed": true`) and nothing new is recorded. The key's own hash is used as the
  request hash, so a redelivery whose volatile fields changed is still a replay and not a `422`.
- **A failure partway through a batch**: each alert is ingested in its own transaction. After a
  `5xx` the provider sends the whole notification again. Alerts that already committed are
  replayed when the provider sends a delivery id. Without one (Alertmanager) they join their open
  incident, which is harmless.

## Admin API and the Integrations page

`/integrations` in the web app (admins only) lists every integration with its webhook URL, service,
alerts in the last 24 h, rejected or failed deliveries, and the **last delivery result**. From
there an admin can:

- **Connect** a provider for a service. The secret is shown once, together with setup instructions
  for that provider that already contain the URL and the secret.
- **Send test**: Fireline signs a realistic sample with the stored secret and runs it through
  verification and normalization. It shows what would be ingested, ingests nothing, and appears in
  the log as `test`.
- **Recent deliveries**: the last 100 requests with outcome, HTTP status, message, duration,
  the provider's delivery id and, for each alert, its decision and incident.
- **Settings**: name, service, route-by-service, default severity, and for GitHub the branches and
  workflows to watch. Enable or disable the integration.
- **Generate new secret** (takes effect immediately) or **Set secret**. Sentry generates its own
  client secret, so the admin pastes it into Fireline.

| Method | Path | |
| --- | --- | --- |
| `GET` | `/api/v1/admin/integrations` | list, with `last_delivery`, `failures_24h`, `alerts_24h`, `webhook_path`, `secret_hint` (last 4 characters) |
| `POST` | `/api/v1/admin/integrations` | `{ provider, name, serviceId, routeByService?, defaultSeverity?, config?, secret? }`; returns `secret` once |
| `PATCH` | `/api/v1/admin/integrations/:id` | any of `name, serviceId, routeByService, defaultSeverity, config, enabled` |
| `DELETE` | `/api/v1/admin/integrations/:id` | |
| `POST` | `/api/v1/admin/integrations/:id/rotate-secret` | returns the new `secret` once |
| `PUT` | `/api/v1/admin/integrations/:id/secret` | `{ secret }` (16–200 printable characters) |
| `POST` | `/api/v1/admin/integrations/:id/test` | dry run of a signed sample |
| `GET` | `/api/v1/admin/integrations/:id/deliveries` | delivery log |

Every change is written to the audit log (`integration.create`, `update`, `rotate_secret`,
`set_secret`, `delete`).

## Setting up each provider

**Prometheus Alertmanager** (`alertmanager.yml`):

```yaml
route:
  receiver: fireline
receivers:
  - name: fireline
    webhook_configs:
      - url: http://localhost:4000/api/v1/integrations/prometheus/int_…
        send_resolved: true
        http_config:
          authorization:
            type: Bearer
            credentials: fl_int_…
```

Labels used: `alertname`, `severity`, `service` (routing), `dedup_key` (optional grouping).
Annotations used: `summary`, `description`, `runbook_url`.

**Grafana**: *Alerting → Contact points → New → Webhook*. Set the URL, then under *Optional
settings* set *HMAC signature* to the secret, keep the header `X-Grafana-Alerting-Signature`, and
set the timestamp header `X-Grafana-Alerting-Timestamp`. Older Grafana versions without HMAC can
send the secret as the *Authorization header* (scheme `Bearer`) instead.

**Sentry**: *Settings → Developer Settings → New Internal Integration*. Set the Webhook URL, turn on
*Alert Rule Action*, give *Issue & Event* read access, and subscribe to `issue` and `error`. Copy the
**Client Secret** into Fireline with *Set secret*. Then add the action "Send a notification via
<integration>" to issue and metric alert rules.

**GitHub Actions**: repository or organization *Settings → Webhooks → Add webhook*. Use the payload
URL, content type `application/json`, the secret, and the single event *Workflow runs*. GitHub
sends a `ping` straight away, and it appears as *ignored · Ping: the webhook is connected*.

## Trying it locally

`scripts/integration-samples/` holds realistic payloads for every provider. The same files are used
by the tests. `npm run integration:send` signs one the way its provider would and posts it:

```sh
# connect GitHub Actions on the Integrations page, then:
npm run integration:send -- github-workflow-failure \
  --url http://localhost:4000/api/v1/integrations/github/int_… --secret fl_int_…
# → 202, decision incident_created, INC-…

npm run integration:send -- github-workflow-failure --url … --secret … --delivery same-id --repeat 2
# → the second is "replayed": true

npm run integration:send -- github-workflow-success --url … --secret …
# → resolve; with auto-resolve the incident closes
```

Samples: `prometheus-firing`, `prometheus-resolved`, `grafana-firing`, `sentry-issue-created`,
`sentry-event-alert`, `sentry-issue-resolved`, `sentry-metric-alert`, `github-workflow-failure`,
`github-workflow-success`, `github-ping`.

## Tests

- `apps/api/test/integration-adapters.test.ts` (unit): severity mapping, titles, deduplication
  keys, label-order-independent fingerprints, Sentry and GitHub action mapping, branch and workflow
  filters, every adapter's `sign()` against its own `verify()`, Grafana timestamp windows, HMAC edge
  cases.
- `apps/api/test/integrations.test.ts` (against Postgres and Redis): the admin API (secret shown
  once, tenancy, validation, audit). For each provider: sample payloads end to end into incidents,
  resolves, duplicate events grouping, redeliveries replayed, invalid or missing signatures,
  tampered bodies, stale timestamps, malformed JSON, wrong shapes, disabled integrations,
  maintenance, a Postgres outage answered with `503` followed by a successful retry, IP lock-out
  and log pruning.

## Design notes

- **The integration id is in the URL**, because Sentry and GitHub can't add custom headers. The
  id (`int_` + ULID) is not a secret. Authentication always comes from the secret or the signature.
- **Secrets are stored in plaintext, like webhook signing secrets.** Checking an HMAC needs the key
  itself, so a hash would not work. The API never returns a secret after the response that created
  it, only its last four characters.
- **Raw bodies.** `/api/v1/integrations/*` is parsed with `express.raw` (limit 1 MB, since Sentry
  events carry stack traces), so the signature is checked over the exact bytes the provider
  signed. JSON is parsed only after that.
- **Request bodies are not stored** in the delivery log, because Sentry payloads can contain request
  data and user details. The log keeps the event, outcome, message and the per-alert results.
