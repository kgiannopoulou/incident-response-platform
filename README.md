# Fireline — Incident Response Platform

[![CI](https://github.com/kgiannopoulou/incident-response-platform/actions/workflows/ci.yml/badge.svg)](https://github.com/kgiannopoulou/incident-response-platform/actions/workflows/ci.yml)
[![CodeQL](https://github.com/kgiannopoulou/incident-response-platform/actions/workflows/codeql.yml/badge.svg)](https://github.com/kgiannopoulou/incident-response-platform/actions/workflows/codeql.yml)
![Tests](https://img.shields.io/badge/tests-579%20passing-brightgreen)
[![Coverage](https://img.shields.io/badge/coverage-92%25%20lines-brightgreen)](docs/testing.md)
[![Ingestion](https://img.shields.io/badge/ingestion-~340%20alerts%2Fs%20per%20API%20process-blue)](docs/benchmarks.md)
[![OpenAPI](https://img.shields.io/badge/OpenAPI-3.1-6BA539)](docs/openapi.json)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6)
[![Release](https://img.shields.io/github/v/release/kgiannopoulou/incident-response-platform)](https://github.com/kgiannopoulou/incident-response-platform/releases)

A self-hosted incident-management platform for receiving monitoring alerts, correlating them into
incidents, coordinating responders, managing escalations, investigating causes and producing
postmortems.

Built to explore the engineering behind production incident-management systems — deduplication
under concurrency, a state machine enforced twice, an append-only audit trail, paging that survives
a lost queue, real-time updates with replay, multi-tenant isolation, and AI used where it can be
checked — rather than simply reproducing their UI.

> *"Our checkout service is down."* Follow it from the first automated alert → incident → page →
> escalation → acknowledgement → investigation → resolution → postmortem, in one `docker compose up`.

![Simulating a production incident on the dashboard](docs/screenshots/simulate-incident.gif)

*▶ Simulate production incident: CPU and latency warnings, checkout failures grouped and raised to a
SEV1, the database running out of connections — every alert through the real ingestion pipeline,
the dashboard updating live over SSE.*

![AI Incident Investigator](docs/screenshots/investigation.jpg)

*The incident investigator on the same incident: it found the `v2.14.0` deploy six minutes before
the first alert, the new connection-pool errors after it, and Postgres running out of connections as
the likely symptom — every claim backed by evidence chips, and a timeline that starts before the
incident did.*

## Architecture

```mermaid
flowchart LR
  subgraph clients[" "]
    MON["Monitoring tools /<br/>apps with the SDK"]
    CI["CI/CD"]
    BR["Browser"]
  end
  MON -- "POST /alerts, /logs<br/>API key" --> API
  CI -- "POST /deployments<br/>API key" --> API
  BR -- "HTTPS + cookie" --> WEB["apps/web<br/>Next.js"]
  BR -- "REST + SSE" --> API["apps/api<br/>Express"]
  API -- "SQL, one transaction<br/>per change" --> PG[("PostgreSQL<br/>source of truth")]
  API -- "job ids after COMMIT,<br/>pub/sub + stream" --> RD[("Redis<br/>BullMQ, SSE fan-out,<br/>rate limits")]
  RD <--> WK["apps/worker<br/>escalation · notifications ·<br/>webhooks · AI drafts ·<br/>investigations · sweeper"]
  WK --> PG
  WK -- "email" --> SMTP["SMTP / Mailpit"]
  WK -- "signed POST" --> HOOK["Webhook receivers"]
  WK -- "redacted context" --> CL["Claude API<br/>(optional)"]
```

| Path | What it is |
| --- | --- |
| [`apps/api`](apps/api) | Express 5 + TypeScript REST API: ingestion, incidents, services, escalation, postmortems, investigations, audit log, SSE |
| [`apps/worker`](apps/worker) | BullMQ worker: escalation, email and webhook delivery, AI drafts, the investigator, the recovery sweeper |
| [`apps/web`](apps/web) | Next.js 16 (App Router) + Tailwind dashboard |
| [`apps/simulator`](apps/simulator) | `npm run demo:incident` and smaller scenarios, sent over HTTP with the SDK |
| [`packages/database`](packages/database) | Plain-SQL migrations (13), runner, seed, pool + transaction helper, test fixtures |
| [`packages/shared`](packages/shared) | Domain types, zod schemas, state machine, rules, dedup, postmortem generator, investigator engine (pure, unit-tested) |
| [`packages/alert-sdk`](packages/alert-sdk) | `@incident-platform/sdk`, the publishable client |
| [`docs`](docs) | [Architecture & decisions](docs/architecture.md) · [Threat model](docs/threat-model.md) · [Incident lifecycle](docs/incident-lifecycle.md) · [Failure handling](docs/failure-handling.md) · [API](docs/api.md) + [OpenAPI](docs/openapi.json) · [Testing](docs/testing.md) · [Benchmarks](docs/benchmarks.md) |

Stack: TypeScript everywhere, Node.js 22, Express 5, PostgreSQL 16 (raw SQL via `pg`), Redis 7,
BullMQ, Next.js 16 / React 19, Tailwind 4, zod, Anthropic SDK, Vitest, Docker Compose, GitHub Actions.

## Contents

[Architecture](#architecture) · [Features](#features) · [Incident lifecycle](#incident-lifecycle) ·
[Alert ingestion](#alert-ingestion) · [Monitoring integrations](#monitoring-integrations) · [On-call](#on-call-scheduling) · [Slack & Discord](#slack-and-discord) · [Status pages](#public-status-pages) · [Service map](#service-dependency-map) · [Deduplication](#deduplication-strategy) ·
[Background jobs](#background-jobs) · [Real-time](#real-time-architecture) · [AI](#ai-used-carefully) ·
[Database](#database-design) · [Security](#security) · [Failure handling](#failure-handling) ·
[Performance](#performance-under-load) · [Running locally](#running-locally) · [API](#api-documentation) · [Testing](#testing) ·
[CI/CD](#cicd) · [Engineering decisions](#engineering-decisions)

## Features

| | |
| --- | --- |
| **Alert ingestion** | `POST /api/v1/alerts` with per-service API keys (hashed), four severities, deduplication keys, metadata, PagerDuty-style `resolve`, `Idempotency-Key`, per-key rate limits |
| **Monitoring integrations** | Prometheus Alertmanager, Grafana, Sentry and GitHub Actions webhooks — bearer / HMAC-verified, normalized into the common alert format and fed to the *same* ingestion pipeline; Integrations page with setup snippets, signed test, delivery log |
| **On-call scheduling** | Team schedules with rotations (N days/weeks, local handover time, time zone, layers) and overrides for holidays or sickness; escalation steps target "whoever is on call", resolved when the page goes out; dashboard with a calendar |
| **Slack & Discord** | Incident cards in a channel with *Acknowledge*, *Assign to me*, *View details*, *Open in Fireline*; replies and live card updates for severity increases, escalations, acknowledgements and resolutions; Slack OAuth and Discord bot install, `/incident` command, encrypted credentials, signed + replay-proof interactions routed through the normal incident commands |
| **Status pages** | A public `/status/<slug>` page per audience: chosen services under public names, five service states, customer-written incident posts with *Investigating → Identified → Monitoring → Resolved* updates, scheduled maintenance that starts and ends itself, 90-day history, email subscriptions (double opt-in) — nothing internal unless it was explicitly published |
| **Service map** | Dependencies with kind and hard / soft criticality, managed on each service's page (same organization, no self-dependencies, no cycles, safe under concurrency); a React Flow map coloured by health with *possible impact* on dependents of unhealthy services; an incident's blast radius; the investigator walks the same graph |
| **Correlation** | Repeats join the open incident (`Alerts: 4`); a worse repeat raises severity; matching rules per service (open / record only / suppress); maintenance windows |
| **Incident lifecycle** | `triggered → acknowledged → investigating → mitigated → resolved`, validated in the API *and* a Postgres trigger, row-locked against double clicks |
| **Responders** | Exactly one Incident Commander (database-enforced), responders, read-only observers, hand-over |
| **Escalation** | Ordered policies (`0 min → team, 5 min → lead, 10 min → manager`), user and team targets, acknowledgement timeout for SEV1/SEV2 as a cancellable delayed job, *Escalate* on demand |
| **Notifications** | Email pages (Mailpit locally) and HMAC-signed webhooks with a delivery log, retries, dead-letter queue, SSRF guard; SDK helper to verify them |
| **Timeline** | Typed, append-only, hash-chained audit log of every action; tampering is detectable |
| **Real-time** | Server-Sent Events through Redis, with event ids and replay after reconnect |
| **AI Incident Investigator** | Correlates alerts, deployments, log patterns and dependencies into ranked, evidence-backed hypotheses and a reconstructed timeline — a Claude agent over read-only tools, or offline rules |
| **Postmortems** | Drafted from the immutable timeline on resolve; AI-assisted draft as a reviewed suggestion with checked citations; publish, action items, Markdown export |
| **Dashboard** | Active incidents, MTTA / MTTR over 7 / 30 / 90 days, per day / service / severity, service health |
| **Simulator** | `npm run demo:incident` or a dashboard button: a whole outage — deploys, logs, alerts, responders |
| **SDK** | [`@incident-platform/sdk`](packages/alert-sdk): `alert`, `resolve`, `captureException`, `monitor`, `deployment`, `logs`, webhook verification; zero dependencies |
| **Operations** | `docker compose up` for everything, health/readiness checks, worker heartbeats, System page with queues and dead letters, graceful shutdown |

<details>
<summary><b>More screenshots</b></summary>

![Incident page](docs/screenshots/incident-page.jpg)

*The incident page: state-machine actions, the investigator, the live hash-verified timeline,
responders by role, paging and grouped alerts.*

![Dashboard](docs/screenshots/dashboard.jpg)

| AI postmortem draft — a suggestion with cited events | Review gate after applying sections |
| --- | --- |
| ![AI draft](docs/screenshots/postmortem-ai-draft.jpg) | ![AI review](docs/screenshots/postmortem-ai-review.jpg) |
| **Escalation, live** | **Acknowledgement timeout countdown** |
| ![Incident with escalation](docs/screenshots/incident-escalation.jpg) | ![Acknowledgement timeout](docs/screenshots/incident-ack-timeout.jpg) |
| **Escalation policies** | **Signed webhooks with a delivery log** |
| ![Escalation policies](docs/screenshots/escalation-policies.jpg) | ![Webhooks](docs/screenshots/webhooks.jpg) |
| **Background jobs and the dead-letter queue** | **Alert feed** |
| ![System](docs/screenshots/system.jpg) | ![Alerts](docs/screenshots/alerts.jpg) |
| **API keys: rotation and revocation** | **A published postmortem** |
| ![API keys](docs/screenshots/api-keys.jpg) | ![Postmortem](docs/screenshots/postmortem.jpg) |

</details>

## Incident lifecycle

```
TRIGGERED ──► ACKNOWLEDGED ──► INVESTIGATING ──► MITIGATED ──► RESOLVED
    │              │                 │                            ▲
    └──────────────┴─────────────────┴────────────────────────────┘   shortcuts to RESOLVED
```

```ts
export const INCIDENT_TRANSITIONS = {
  triggered: ["acknowledged", "resolved"],
  acknowledged: ["investigating", "resolved"],
  investigating: ["mitigated", "resolved"],
  mitigated: ["resolved"],
  resolved: [], // final: a recurrence is a new incident
};
```

Every move goes through one function, `changeStatus()`: it row-locks the incident, checks the shared
state machine (a Postgres trigger enforces the same table — a test keeps them identical), stamps
`acknowledged_at` / `mitigated_at` / `resolved_at` (MTTA, MTTR), stops escalation, writes the
timeline event and the audit entry, and on resolve pages everyone who was paged and drafts the
postmortem. `resolved → acknowledged` is a `409` with the allowed moves in the body. The full walk
from alert to postmortem is in [docs/incident-lifecycle.md](docs/incident-lifecycle.md).

## Alert ingestion

```
Monitoring tool ──POST /api/v1/alerts──► API key (SHA-256 lookup) ─► rate limit (Redis token bucket)
                  Authorization: Bearer ir_live_…  Idempotency-Key: …       │
                                                                            ▼
                                     idempotency check ─► maintenance? ─► open incident with this key?
                                                                     yes ──► group into it
                                                                     no  ──► matching rules (ordered)
                                                       create incident · record only · suppress
                                                                            │
                                                   after COMMIT: paging job, SSE event, service status
```

```sh
curl -X POST http://localhost:4000/api/v1/alerts \
  -H "Authorization: Bearer ir_live_dev_checkout_api" \
  -H "Content-Type: application/json" \
  -d '{"service":"checkout-api","severity":"critical","title":"Checkout error rate exceeded threshold",
       "description":"Error rate reached 38%","source":"prometheus","deduplicationKey":"checkout-errors",
       "metadata":{"errorRate":38,"region":"eu-west-1"}}'
```

```json
{
  "id": "alert_01M4V1JQA6G5TKEBVMPF8Z6DPZ", "status": "triggered", "receivedAt": "2026-10-13T16:29:54Z",
  "service": "checkout-api", "deduplicationKey": "checkout-errors", "decision": "incident_created",
  "reason": "Default rule: critical/high alerts open an incident",
  "incident": { "id": 64, "number": 64, "status": "triggered", "severity": "sev1", "alertCount": 1 }
}
```

`INFO` / `WARNING` are recorded, `HIGH` / `CRITICAL` open SEV2 / SEV1 incidents unless a rule says
otherwise. API keys (`ir_live_` + 192 random bits) are shown once and stored only as SHA-256, with
rotation (grace period), instant revocation and throttled last-used timestamps. The same keys report
**deployments** (`POST /deployments`) and **logs** (`POST /logs`) — evidence for the investigator.

## Monitoring integrations

Monitoring tools don't have to speak Fireline's API. Each provider posts its own webhook format to
`POST /api/v1/integrations/{prometheus|grafana|sentry|github}/{integration id}`; an adapter verifies
it and converts it into the common alert format, and every alert then goes through `ingestAlert()` —
the function behind `POST /alerts`. One integration layer, no second way to create an incident.

```
Alertmanager  (Bearer secret)        ─┐                ┌─ service · title · description · severity ─┐
Grafana       (HMAC timestamp:body)  ─┤ verify ─► parse ┤   source · deduplicationKey · metadata      ├─► ingestAlert()
Sentry        (Sentry-Hook-Signature)─┤ (raw bytes)     └─ trigger / resolve · idempotency key        ┘   dedup, rules,
GitHub Actions(X-Hub-Signature-256)  ─┘                                                                  incident, paging
```

| | Pages on | Resolves on | Deduplication key |
| --- | --- | --- | --- |
| **Prometheus Alertmanager** | each `firing` alert in a group | `resolved` (`send_resolved`) | `prometheus:<fingerprint>` |
| **Grafana** | `firing` | `resolved` | `grafana:<fingerprint>` |
| **Sentry** | new / regressed issue, issue-alert event, error, metric alert | issue resolved, metric resolved | `sentry:issue:<id>` — events of one issue group together |
| **GitHub Actions** | failed / timed-out run on a watched branch | next green run | `github:<repo>:<workflow>:<branch>` |

- **Authenticated before parsed**: bodies on this path are kept raw so signatures are checked over
  the exact bytes; constant-time comparisons; bad signatures count toward the per-IP lock-out.
  Malformed JSON → `400`, a disabled integration → `403`, Postgres down → `503` so the provider retries.
- **Duplicates vs. redeliveries**: a repeat of the same alert groups into the open incident (normal
  dedup); a *redelivery* of the same request (GitHub *Redeliver*, Sentry `Request-ID`) becomes an
  `Idempotency-Key` and is replayed, recording nothing.
- **Integrations page** (admins): connect a provider for a service, get the secret once with
  ready-to-paste config (`alertmanager.yml`, Grafana contact point, Sentry internal integration,
  GitHub webhook), *Send test* (a signed sample through verification and normalization, nothing
  ingested), last delivery result and a 100-entry delivery log with each alert's decision and
  incident, routing by the alert's own `service`, default severity, GitHub branch/workflow filters.

![Integrations page](docs/screenshots/integrations.jpg)

*Four providers connected to Checkout API: a signed test of the Alertmanager adapter, a rejected
malformed Grafana request, Sentry events grouped into one incident, and GitHub's delivery log — the
redelivered failure replayed onto INC-64 instead of being recorded twice.*

`npm run integration:send -- github-workflow-failure --url … --secret …` posts a correctly signed
sample from [scripts/integration-samples/](scripts/integration-samples). Full reference:
[docs/integrations.md](docs/integrations.md).

## On-call scheduling

An escalation step can page **whoever is on call** for a team's schedule instead of a fixed person.
The worker works out who that is when the step runs, not when the incident opened. A page that goes
out after a handover, or after someone called in sick, reaches whoever is on call at that moment.

```
Escalation step  ──►  On call: Platform primary  ──►  overrides  ──►  rotation layers  ──►  person (or a recorded gap)
                       (resolved at execution time)    newest wins     last running layer wins
```

- **Schedules** belong to a team and have a time zone. **Rotations** list members in hand-over
  order, a start date, a shift length (daily, weekly, every N days/weeks), a local handover time and
  an optional end date. **Overrides** put someone else on call for a window (holiday, sickness, vacation).
- **Time**: timestamps are UTC; calendar maths uses the schedule's zone. A 09:00 handover stays at
  09:00 local across daylight-saving changes (that shift is 23 h or 25 h). Handover times skipped by
  spring-forward happen when the clock jumps past them; repeated ones happen at the first occurrence.
- **Gaps are visible**: a schedule with nobody on call pages no one, says so on the incident
  timeline, and escalation moves on to the next step on time.
- A schedule that a policy still pages can't be deleted.

![On-call dashboard](docs/screenshots/on-call.jpg)

*Payments' weekly rotation (handovers on Monday 09:00 Athens time) with an override for Jordan's long weekend, next
to Platform's daily rotation in New York time, which the Platform escalation policy pages.*

Full reference: [docs/on-call.md](docs/on-call.md).

## Slack and Discord

Responders get the alert where they already are, and can acknowledge it there.

```
incident event ─► chat_notifications (outbox, same transaction) ─► worker "chat" queue ─► Slack / Discord
                                                                     retries · lease · dead letter
button click ─► verify signature (≤ 5 min) ─► claim interaction id ─► workspace → org, chat user → member
            ─► acknowledgeIncident() / assignIncidentToSelf()  ← the same commands as the HTTP API
               role checks · state machine · row lock · timeline · audit
```

- **Install**: *Add to Slack* runs Slack's OAuth v2 flow; *Add bot to Discord* runs Discord's bot
  authorization with the four permissions it needs. The OAuth state is signed, bound to the admin,
  and single use. Tokens are stored AES-256-GCM-encrypted with a key that only exists in the environment.
- **Messages**: the first message of an incident is a card with buttons. Later events (severity
  increase, escalation, acknowledgement, resolution) reply under it and **edit the card** to the
  current state, so *Acknowledge* disappears once someone has. Each message is saved as a row before
  it is sent and reuses the webhook machinery: lease, retries with backoff, dead-letter queue, sweeper.
- **Interactions**: Slack HMAC / Discord Ed25519 over the raw body, 5-minute window, interaction id
  deduplicated, so a replay changes nothing. Five simultaneous *Acknowledge* clicks give one
  acknowledgement, and everyone else is told it already happened. Chat users act as the Fireline
  account they linked (via a private, 15-minute link), with that account's role.
- **Failures**: a revoked or expired token, a kicked bot or a lost permission fails the message
  without retrying and flags the workspace *Needs reconnect*. A deleted channel flags it *Channel
  unavailable*. Outages and rate limits are retried.

![Chat Integrations page](docs/screenshots/chat-integrations.jpg)

*The Chat Integrations page with local demo data (no real Slack or Discord app was connected for
this shot): a Slack workspace posting to #incidents with its message log, and a Discord server
flagged* Needs reconnect *after the bot lost a permission.*

Full reference, setup steps and failure table: [docs/chat-integrations.md](docs/chat-integrations.md).

## Public status pages

A status page is the customer-facing view, not the incident dashboard with fewer columns. It is a
separate set of tables, a separate public API and a separate Next.js route tree. Customers see only
what someone chose to publish.

```
admin ─► page: slug · name · logo · description · published?        GET  /api/public/status/:slug
         public services: which ones, public names, order             GET  /api/public/status/:slug/incidents
responder ─► incident post (own title, impact, services) + updates    GET  /api/public/status/:slug/history
             maintenance window (start / end, services)               POST /api/public/status/:slug/subscribe
                │                                                        ▲ whitelisted fields only
                ├─► internal timeline + audit log                        │
                └─► subscriber emails (outbox → worker → retries / DLQ)  /status/<slug> (no login)
```

- **Service states**: *Operational*, *Degraded performance*, *Partial outage*, *Major outage* and
  *Under maintenance*. They come from published incidents and running maintenance windows and,
  with automatic status on, from open incidents: SEV1 → major outage, SEV2 → partial, SEV3 →
  degraded, at most degraded once mitigated. Automatic status shows the state only. The incident's
  title, number, notes, responders and alerts never appear.
- **Publishing**: from the incident page or the page editor, responders write a public title and
  impact, then post *Investigating → Identified → Monitoring → Resolved* updates. Each one is
  written to the incident's timeline and the audit log. Observers of an incident can't publish about
  it. Maintenance windows move to *In progress* and *Completed* on schedule (worker), with an
  update each time.
- **Subscribers**: double opt-in by email. Subscribing answers the same for every address, and is
  limited per address and per IP. Confirm and unsubscribe links carry HMAC-signed tokens and only
  act on a button click. Emails reuse the page-email queue, leases, retries and dead-letter queue.
- **Leak test**: an incident with a secret title, alert metadata, notes and responders, plus an
  unpublished incident. Every public endpoint is checked for 22 kinds of internal data (titles,
  numbers, names, emails, severities, internal service names, ids…) after a post about the incident
  is published.

![Public status page](docs/screenshots/status-page.jpg)

*A public status page with local demo data: a published partial outage on checkout with two updates,
tomorrow's maintenance window, and 90-day bars whose earlier incidents were inserted for the shot.
The page and posts were created through the API, and the demo data was deleted afterwards.*

![Status page editor](docs/screenshots/status-page-admin.jpg)

*The same page in the console: open posts with* Post update*, public services under their public
names (internal names on the left stay internal), and page settings.*

Full reference: [docs/status-pages.md](docs/status-pages.md).

## Service dependency map

Responders can see how services connect, and what else might be affected when one of them fails.

```
service page ─► POST /services/:id/dependencies   (admin; per-organization advisory lock)
                same organization? not itself? not twice? would it close a cycle? → 404 / 400 / 409
                    ▼
            service_dependencies  A → B = "A depends on B" · kind · hard | soft
                    │   composite foreign keys: both ends in the edge's organization
        ┌───────────┼──────────────────────────┬────────────────────────────────┐
        ▼           ▼                          ▼                                ▼
   /service-map   health propagation      /incidents/:n/blast-radius     investigator tool
   React Flow     dependents of an         affected · depends on it ·     upstream = possible causes
   by health      unhealthy service:       potentially affected ·         downstream = possible impact
                  "possible impact"        possible upstream causes       (paths, hard / soft, health)
```

- **Possible impact, not proof.** When a service is unhealthy, everything that depends on it,
  directly or through others, gets an amber dashed outline and a *Possible impact* tag. Its own
  colour keeps showing its own health, and every view says in words that this is a risk to check,
  not a confirmed outage. Nothing derived is ever written back.
- **Blast radius** on the incident page: directly affected services, services that depend on them
  directly, services that depend on them through others (with the path), and possible upstream
  causes, unhealthy ones first. *View on map* tags each role and dims everything else.
- **Rules**: admins manage dependencies on the service page; responders read them. Cycles are
  refused with the loop spelled out (`Postgres → Checkout API → Auth Service → Postgres`), and a
  per-organization advisory lock means two requests can't each add half of one. Traversals are
  breadth-first and cycle-safe anyway, tested on a 10,000-service chain.
- **The investigator** gets the graph: paths up to 6 hops, dependency kind, hard / soft, health
  and open incidents for every service, as citable evidence.

![Service map](docs/screenshots/service-map.jpg)

*The map with local demo data (three demo services and a temporary PostgreSQL outage, removed
afterwards): the four services that depend on Postgres carry* Possible impact*, the edges towards
it are animated, and Checkout API is selected.*

![Blast radius](docs/screenshots/blast-radius.jpg)

*An incident on Checkout API: Storefront Web depends on it; of its upstream dependencies the
unhealthy PostgreSQL Primary is listed first, and the soft Redis dependency is marked "may only degrade".*

Full reference: [docs/service-map.md](docs/service-map.md).

## Deduplication strategy

Four `checkout-errors` alerts are one incident with `Alerts: 4`, not four pages.

- The key is the sender's `deduplicationKey`, or — if it sends none — a fingerprint of service +
  source + title with numbers masked (`CPU 91%` and `CPU 94%` are the same problem).
- **The database settles races.** A partial unique index allows one *open* incident per
  `(service, dedup_key)`. Concurrent alerts `INSERT … ON CONFLICT DO NOTHING`; the loser re-reads
  and joins the winner. 100 identical alerts in flight at once → 1 incident, 100 attached alerts,
  one page (tested — and that test found a deadlock, fixed with `FOR NO KEY UPDATE`).
- A more severe repeat raises the incident's severity (never lowers it) and starts the
  acknowledgement clock if it became a SEV1/SEV2.
- Separately, `Idempotency-Key` makes the *same request* sent twice record one alert, not two.

## Background jobs

```
API ── save incident (COMMIT) ──► escalations: "incident-created" { incidentId }
                                       │  worker pages step 1, schedules step 2 as a delayed job
                                       │  + "ack-timeout" (delayed, removed on acknowledge)
                                       ▼
                                  notifications: "deliver" { notificationId }    email
                                  webhooks: "deliver-webhook" { deliveryId }       signed POST
                                  chat: "deliver-chat" { chatNotificationId }       Slack / Discord
                                  notifications: "deliver-status-email" { statusEmailId }  status page subscribers
                                       │  retries with exponential backoff
                                       ▼  still failing → dead-letter queue (inspect / retry / discard)
API ── "Generate AI draft" ──► ai-drafts        API ── "Investigate" ──► investigations
```

The HTTP request never waits for email, webhooks or a model. Jobs carry only ids — the worker
re-reads current state — and are idempotent: escalation steps row-lock and re-check, deliveries take
a lease and only send rows still `queued`. Per-queue retry policies, a dead-letter queue with
tenant-scoped retry, worker heartbeats on `/health` and the System page, and a sweeper (every 10 s)
that re-drives anything Postgres says is due, so a lost job delays work by seconds instead of losing it.

## Real-time architecture

Open an incident in two windows, acknowledge in one: the other flips from TRIGGERED to ACKNOWLEDGED
instantly ("Alex Morgan updated this incident").

```
API / worker ── one Lua script: XADD to a capped per-org Stream + PUBLISH ──► Redis
                                                                               │ pattern subscription
                         every API instance ◄──────────────────────────────────┘
                              │ SSE, per organization; event id = stream id
                           browsers ── reconnect with Last-Event-ID ──► replay what was missed (or "resync")
```

Events from the API *and* the worker reach every browser of that organization, whichever API
instance it is connected to; a dropped connection or an API restart doesn't leave a dashboard stale.

## AI, used carefully

Two features, one rule: **AI suggests, people decide, and every claim must point at evidence the
system can check.** Both run as worker jobs, redact credentials, emails and IPs before anything
leaves, use `claude-opus-5-5` with a server-side refusal fallback — and both have a deterministic
offline implementation (labelled as such, never as AI), so everything works without an API key.

**AI Incident Investigator** — *during* the incident. Connects alerts, deployments, log patterns
(fingerprinted, compared with a baseline) and service dependencies:

- **An agent where one earns it**: Claude chooses which evidence to pull through read-only tools —
  `list_alerts`, `list_deployments`, `search_logs`, `get_service_dependencies`,
  `list_related_incidents`, `get_incident_timeline` — bounded to 10 turns and 16 tool calls, and ends
  with a `submit_findings` call whose schema is enforced (`strict: true`).
- **Citations checked against a ledger**: the evidence store records every item its tools returned;
  findings may only cite those ids (`deploy:12`, `log:9811`, `alert:alert_01J…`). Invented citations
  are removed with a warning; an unsupported hypothesis drops to low confidence.
- **Tenant isolation in the tools**, not the prompt; tool output treated as data, never instructions.
- **Ranked hypotheses** with evidence for *and against*, next checks, a reconstructed timeline and
  open questions. *Post to timeline* turns one into the responder's note, marked unconfirmed.

**AI-assisted postmortem drafts** — *after* the incident. The model gets the incident, alerts,
responder notes and timeline (redacted, capped, every event with its id) and returns a
schema-validated suggestion where every statement cites timeline events; hallucinated citations are
stripped and flagged. The reviewer picks sections to apply; the root cause arrives as an
`[Unconfirmed AI hypothesis …]`; publishing requires an explicit review. **AI-generated postmortems
are treated as drafts; source timeline data remains authoritative.**

Details: [docs/architecture.md › AI incident investigator](docs/architecture.md#ai-incident-investigator)
and [› AI-assisted postmortem drafts](docs/architecture.md#ai-assisted-postmortem-drafts).

## Database design

```mermaid
erDiagram
  organizations ||--o{ organization_members : has
  users ||--o{ organization_members : "belongs to"
  organizations ||--o{ teams : has
  organizations ||--o{ escalation_policies : has
  escalation_policies ||--o{ escalation_steps : "ordered steps"
  escalation_steps ||--o{ escalation_step_targets : "users / teams / schedules"
  teams ||--o{ on_call_schedules : "on call"
  on_call_schedules ||--o{ on_call_rotations : "layers"
  on_call_rotations ||--o{ on_call_participants : "turn order"
  on_call_schedules ||--o{ on_call_overrides : "cover"
  on_call_schedules ||--o{ escalation_step_targets : "paged as"
  organizations ||--o{ services : has
  services ||--o{ service_dependencies : "depends on"
  services ||--o{ api_keys : "hashed keys"
  services ||--o{ alert_rules : "ordered rules"
  services ||--o{ alerts : receives
  services ||--o{ deployments : "changes"
  services ||--o{ log_events : "log lines"
  services ||--o{ incidents : affects
  incidents ||--o{ incident_alerts : groups
  alerts ||--o{ incident_alerts : "grouped into"
  incidents ||--o{ incident_responders : has
  incidents ||--o{ timeline_events : "append-only, hash-chained"
  incidents ||--o{ notifications : pages
  incidents ||--o| postmortems : has
  incidents ||--o{ postmortem_ai_drafts : "AI suggestions"
  incidents ||--o{ incident_investigations : "findings + evidence ledger"
  organizations ||--o{ webhook_endpoints : has
  webhook_endpoints ||--o{ webhook_deliveries : "outbox rows"
  organizations ||--o{ audit_log : records
```

Plain SQL migrations with comments on every table, in
[`packages/database/migrations`](packages/database/migrations). Constraints carry the rules that must
never break: one open incident per dedup key, one commander per incident, valid status transitions,
append-only timeline, one AI draft / investigation in flight per incident, same-tenant references.

## Security

Fireline holds credentials every monitored service uses and makes outbound calls from inside the
network, so it gets a real [threat model](docs/threat-model.md): assets, actors, trust boundaries,
STRIDE per element with the mitigating code and the test that proves it, and accepted residual risks.

| Control | |
| --- | --- |
| API key hashing | SHA-256, shown once, rotation with grace period, revocation, last-used |
| Rate limiting | Per-key token bucket (atomic Lua in Redis), bad-key IP lock-out, login throttling per account and IP |
| RBAC | `admin` / `responder` org roles; commander / responder / read-only observer per incident |
| Secure cookies | httpOnly, `SameSite=Strict`, `Secure` + HSTS behind HTTPS; HS256-pinned JWTs with issuer/audience |
| CSRF protection | Origin check on every cookie-authenticated write and on login; JSON-only bodies |
| Input validation | zod for every body, validated query params, body limits (`413`) |
| SQL injection | Parameterized queries only; hostile-input tests |
| Organization isolation | Every query tenant-scoped, foreign ids are `404`; 36 routes tested with another tenant's ids |
| Audit logs | Every change in the same transaction, sign-ins included; append-only hash-chained timeline |
| Webhook signatures | HMAC-SHA256 with timestamp (replay window); constant-time verifier in the SDK |
| Chat integrations | Slack signing secret / Discord Ed25519 verified over raw bytes, 5-minute window, interaction ids deduplicated; credentials AES-256-GCM-encrypted, never returned; actions only as a linked member, through the normal role checks |
| Status pages | Public API built from whitelisted fields, unpublished pages `404`; raster-only logos checked by magic bytes; double opt-in with HMAC-signed links, no address enumeration, per-IP limits; leak test over every public endpoint |
| Service map | Dependencies only between services of one organization: API check plus composite foreign keys; admin-only writes; cycle check under a per-organization advisory lock; bounded traversals |
| SSRF | Webhook targets checked on the resolved address (DNS-rebinding safe), no redirects |
| Secrets | Environment only; a real install refuses a weak `JWT_SECRET` |
| Supply chain | `npm audit` job, CodeQL `security-extended`, Dependabot, non-root containers |

Report vulnerabilities privately: [SECURITY.md](SECURITY.md).

## Failure handling

*What if Redis goes down? Postgres? Two acknowledgements at once? The worker crashes mid-send? The
same webhook arrives twice?* Each is answered, with the test that proves it, in
[docs/failure-handling.md](docs/failure-handling.md). In short:

| What if… | |
| --- | --- |
| Redis goes down | Alerts still accepted in milliseconds (deadlines + fail-open); pages go out within 10 s of Redis returning; `/health` says `degraded` |
| PostgreSQL goes down | `503` + `Retry-After` within 5 s so senders retry; the API survives a database restart (it used to crash — no pool `error` listener) |
| Two alerts at once | One incident (partial unique index) |
| Two acknowledgements at once | One wins, one gets `409` (row lock + state machine) |
| Delivery fails | Exponential backoff, then the dead-letter queue |
| The worker crashes mid-job | Leases + sweeper: never two sends in parallel, never dropped, stable Message-IDs for the rare duplicate |
| The same webhook twice | `Idempotency-Key`: recorded once, the first response replayed |

## Performance under load

[docs/benchmarks.md](docs/benchmarks.md) — `npm run loadtest` fires an alert storm at a running stack
and checks it stayed correct; the same shape runs in CI as
[`ingestion-load.test.ts`](apps/api/test/ingestion-load.test.ts).

| 2,000 alerts, 20 problems | Throughput | API p50 | API p95 | API p99 |
| --- | ---: | ---: | ---: | ---: |
| 10 in flight | 318 alerts/s | 17 ms | 22 ms | 39 ms |
| 50 in flight | 345 alerts/s | 121 ms | 144 ms | 337 ms |

One API process on a laptop (Ryzen 7 5800H, Postgres and Redis in Docker). Every run: exactly one
incident per problem, every alert attached, one page per incident, no 5xx. It saturates at ~340
alerts/s per process — every alert is a full Postgres transaction — and the API is stateless, so it
scales out. The API measures its own ingestion latency too: the **System** page shows alerts/s and
p50 / p95 / p99 live (`GET /api/v1/admin/ingestion`).

The first storm run **found a bug**: under a race for the same key, the losing request had already
taken an incident number, so `INC-4` never existed. Deduplication was never wrong, but numbers had
gaps; the loser now returns its number while it still holds the lock.

## Running locally

**Everything in Docker** — only Docker needed:

```sh
git clone https://github.com/kgiannopoulou/incident-response-platform.git
cd incident-response-platform
cp .env.example .env
docker compose up -d            # web, api, worker, postgres, redis, mailpit; migrates + seeds on first start
npm run smoke                   # optional (needs Node): alert → incident → email page → ack → resolve
```

```
┌───────────────────────────┐
│ web      Next.js   :3000  │   http://localhost:3000   alex@acme.test / password123 (admin)
│ api      Express   :4000  │   http://localhost:4000/health
│ worker   BullMQ           │
│ postgres 16        :5435  │
│ redis    7         :6380  │
│ mailpit  SMTP/UI   :8025  │   http://localhost:8025   every page the worker sends
└───────────────────────────┘
```

`sam@acme.test`, `jordan@acme.test` and `riley@acme.test` are responders (same password; local demo
accounts only). Containers have healthchecks, run as non-root behind tini and shut down gracefully.
`docker compose run --rm migrate` re-applies migrations; with Node installed, `npm run db:migrate` and
`npm run db:seed` (wipes the demo data) work against the same database.

**Development with hot reload** (Node.js 20+):

```sh
cp .env.example .env            # then set JWT_SECRET to a long random string
npm run infra:up                # Postgres, Redis, Mailpit only
npm install
npm run db:migrate
npm run db:seed
npm run dev:api                 # three terminals
npm run dev:worker
npm run dev:web
```

Set `ANTHROPIC_API_KEY` in `.env` to have Claude write postmortem drafts and run the investigator
(`AI_POSTMORTEM_MODEL` / `INVESTIGATOR_MODEL`, default `claude-opus-5-5`); without it both use their
offline implementations.

### Simulate a production incident

Click **▶ Simulate production incident** on the dashboard (as Alex), or:

```sh
npm run demo:incident                         # deploys, logs and alerts of a checkout outage (~15 s)
npm run demo:incident -- --speed 5 --respond  # …and play the responders through to the postmortem
```

```
  -  26 h  DEPLOY    checkout-api      v2.13.4 — Retry card authorisation once on gateway timeout
  -50 min  DEPLOY    auth-service      v5.2.1 — Rotate session signing keys
  - 6 min  DEPLOY    checkout-api      v2.14.0 — Raise checkout worker concurrency 8 → 32 per pod

00:00  WARNING   checkout-api       CPU > 85% on checkout-7f9c                recorded
00:03  WARNING   checkout-api       Checkout p99 latency 1800ms               INC-64 opened (SEV3)
00:05  HIGH      checkout-api       Checkout error rate exceeded threshold    INC-65 opened (SEV2)
00:08  CRITICAL  checkout-api       Checkout error rate exceeded threshold    grouped into INC-65 (SEV1, 2 alerts)
00:12  CRITICAL  postgres-primary   Connection pool exhausted (500/500)       INC-66 opened (SEV1)
00:15  CRITICAL  checkout-api       Checkout error rate exceeded threshold    grouped into INC-65 (SEV1, 3 alerts)

— responders (Sam Rivera) —
00:18  Sam       acknowledges INC-65                                          ok
00:21  Sam       starts investigating                                         ok
00:22  Sam       runs the incident investigator                               ok
 …
00:44  Sam       asks for an AI postmortem draft                              draft requested → …/incidents/65/postmortem
```

Watch the Payments team get paged in Mailpit, leave the SEV1 unacknowledged to see the
acknowledgement timeout page the team lead early, and open INC-65's investigation.

From an application, with the SDK:

```ts
import { IncidentClient } from "@incident-platform/sdk";

const incidents = new IncidentClient({ apiKey: process.env.INCIDENT_API_KEY! });

await incidents.alert({ severity: "critical", title: "Database connection failure", deduplicationKey: "db-connection" });
await incidents.deployment({ version: "v2.14.0", description: "Raise worker concurrency" }); // from CI/CD
```

## API documentation

The full reference is [docs/api.md](docs/api.md): alerts, auth, incidents and their actions,
services and API keys, dependencies, deployments and logs, investigations, postmortems and AI
drafts, escalation policies, webhooks, metrics, the simulator, the SSE stream, background jobs and
health. Machine endpoints authenticate with `Authorization: Bearer ir_live_…`; everything else with
the session cookie (or a Bearer session token for scripts).

**OpenAPI 3.1**: served at [`GET /api/v1/openapi.json`](http://localhost:4000/api/v1/openapi.json)
and committed as [docs/openapi.json](docs/openapi.json) — load it into Swagger UI, Postman or an
OpenAPI client generator. Request bodies are generated from the same zod schemas the routes
validate with, and a test fails if a route exists that the document doesn't list (or the committed
file is stale: `npm run openapi`).

## Testing

**579 tests**, most of them integration tests against a real Postgres and Redis (no mocks for the
database) — strategy, coverage and what they found in [docs/testing.md](docs/testing.md).

```sh
npm test                    # everything (needs the docker compose Postgres + Redis)
npm run test:unit           # shared logic, SDK, simulator — no services
npm run test:integration    # API + worker
npm run test:coverage
npm run lint && npm run typecheck
npm run smoke               # end to end against a running stack
npm run loadtest            # alert storm + latency percentiles against a running stack
```

| Business rule | How it's tested |
| --- | --- |
| `triggered → acknowledged ✓` · `acknowledged → investigating ✓` · `investigating → resolved ✓` · `resolved → investigating ✗` | The table over HTTP (409, row unchanged), all 20 pairs, the API table vs the database trigger on all 25, 2,000 random walks |
| 100 alerts with the same key → **1 incident, 100 attached alerts** | Sequentially *and* all 100 at once (one `incident_created`, 99 `grouped`, one page) |
| Notification attempt 1 → failure, 2 → failure, **3 → success** | Real BullMQ workers with production job options; all-fail → dead-lettered once |
| **400 alerts at once for 20 problems** → 20 incidents, 400 attached, one page each, gapless numbers | Two services, shuffled, all concurrent; plus 200 retried deliveries with `Idempotency-Key` recorded once |
| Escalation job delayed past a **handover** → pages the **new** on-call person | Worker runs the step "tomorrow" (faked clock); also an override added after the incident opened, overlapping overrides, empty rotations, DST and time-zone boundaries in the rotation maths |
| **Repeated Slack clicks** → one acknowledgement | The same request replayed returns the stored answer; five concurrent clicks from two people → one state change, one audit row, one chat update |
| Revoked / expired chat credentials, failed deliveries | Revoked token → no retries, *Needs reconnect*; expired token refreshed and re-encrypted; 503 / 429 retried then failed; a malformed request dead-lettered |
| **Private incidents never appear publicly** | Secret incident title, notes, alert metadata, responders and an unpublished incident → every public endpoint checked for 22 kinds of internal data; unpublished pages and other pages' posts `404` |
| **Concurrent dependency edits can't create a cycle** | A → B and B → A at the same moment: one `201`, one `409`; ten copies of one edge → one row; a 400-service, 1,200-edge graph still refuses a cycle through all of it |
| **Org A cannot read Org B incidents** | 36 id-addressed routes called by Org B's admin with Org A's ids → all `404`; lists clean; the investigator's tools return nothing across tenants |

Also: outages (the app built against a Redis and a Postgres that are down; backends killed
mid-flight), idempotency under concurrency, delivery leases, CSRF / brute force / forged JWTs / SQL
injection, SSRF via DNS, the investigator's correlation engine, its agent loop against a scripted
model (requests, tool results, citation checks, failure modes), AI-draft redaction and review gate,
realtime replay, the SDK end to end over HTTP. Writing the tests found a deadlock, a crash on
database restart, two `500`s that should have been `400`/`413`, an inconsistent tenant check and,
under load, gaps in incident numbers — all fixed.

## CI/CD

```
Push / Pull Request
        │
        ├── ESLint ──────────── Node workspaces + Next.js rules
        ├── TypeScript check ── every workspace
        ├── Unit tests ──────── with coverage
        ├── Integration tests ─ API + worker against Postgres 16 + Redis 7 service containers
        ├── Build ───────────── Next.js production build; SDK compiled, packed, smoke-imported
        ├── Docker ──────────── all images, `docker compose up --wait`, end-to-end smoke test
        └── Audit ───────────── no high/critical advisories in production dependencies
```

Plus CodeQL and Dependabot. **Delivery**: a version tag (`v1.0.0`) re-runs CI, publishes the `api`,
`worker` and `web` images to `ghcr.io/kgiannopoulou/fireline-*` and creates a GitHub release with
the packed SDK; `docker compose -f docker-compose.yml -f deploy/docker-compose.images.yml up -d
--no-build` runs a release without building.

## Engineering decisions

The longer versions, with trade-offs, are in [docs/architecture.md](docs/architecture.md).

**Why PostgreSQL?** Incidents are strongly relational (organizations → services → alerts →
incidents → responders → timeline) and the hard parts are transactional: "open an incident unless
one is already open for this key", "acknowledge unless someone just did", "page level 2 exactly once".
Postgres settles those with unique indexes, row locks and triggers, so correctness doesn't depend on
every code path remembering a rule — and it is the single source of truth everything else can be
rebuilt from.

**Why Redis?** Ephemeral, fast-changing state: BullMQ queues and delayed escalation jobs, the SSE
fan-out between API instances, per-key token buckets. Nothing in Redis is the only copy of anything
that matters — notification rows, escalation deadlines and AI requests live in Postgres — so a Redis
outage degrades the platform (pages a few seconds late, no live updates) instead of losing data.

**Why SSE rather than WebSockets?** Almost all real-time traffic is server → browser. SSE is plain
HTTP: cookie authentication, proxies and reconnects come for free, and `Last-Event-ID` gave replay
almost for free too. Actions go through the normal REST API, where validation, authorization and
audit already live.

**Why append-only timeline events?** The timeline is the incident's record: what the postmortem,
the metrics and the AI features are built from, and what someone reaches for when asking "who did
what, when?". So it is never edited — no update path in the code, Postgres triggers refuse `UPDATE`
and `DELETE`, and a hash chain makes changes behind the application's back detectable. Corrections
are new events.

**Why separate workers?** Email, webhooks and model calls are slow and fail in ways the platform
doesn't control. If they ran inside the ingestion request, a slow SMTP server or a dead webhook
receiver would make alerts slow or lost exactly when they matter. The API commits and returns; the
worker retries with backoff, dead-letters what can't be delivered, and scales independently.

**Why side effects only after COMMIT?** Domain code records events and jobs on an `Effects`
collector that is flushed after the transaction commits, so nobody is paged for an incident that
rolled back; the opposite gap (committed, then crashed before enqueueing) is closed by the sweeper.

**Why a fast hash for API keys?** They are 192-bit random secrets, not passwords: there's nothing for
bcrypt to protect against, and a deterministic SHA-256 allows an indexed lookup on every request.

**Why an agent for investigation but not for postmortems?** Drafting a postmortem has a known input
— the whole incident — so one structured call is simpler and cheaper. Investigating doesn't: which
deployment, which log pattern, which dependency matters depends on what the evidence shows, so the
model chooses its next query. Both are bounded, read-only and validated against the evidence they
were given.

## Roadmap

- An eval set for the drafter and investigator (resolved incidents with known root causes: is the
  right hypothesis ranked first? any invented facts?) before changing prompts, tools or models
- More investigator evidence: traces, metrics queries, feature-flag changes, provider status pages
- SMS / push channels and per-person contact preferences; Microsoft Teams next to Slack and Discord
- Server-side session revocation, SSO and MFA; scoped API keys (trigger-only vs. resolve)
- Status page components grouped by product area, custom domains, and SMS / webhook subscribers
