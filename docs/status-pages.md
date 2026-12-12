# Public status pages

Each organization can publish one or more status pages at `/status/<slug>`. A status page shows
service health, ongoing incidents and maintenance, and has an email subscription. It doesn't
require a login, and it is a separate view from the incident dashboard: nothing about an internal
incident appears on it unless someone wrote the public version and published it.

```
                      console (signed in)                              public (no login)
admin ── Status pages ─► page: name · slug · logo · description        GET /api/public/status/:slug
                         public services (chosen, renamed, ordered)    GET /api/public/status/:slug/incidents
                         published? · automatic status? · subscriptions? GET /api/public/status/:slug/incidents/:id
responder ── incident page / editor ─► public incident or maintenance  GET /api/public/status/:slug/history
             own title · impact · affected services · updates          POST …/subscribe · …/subscribers/confirm|unsubscribe
                 │                                                              ▲
                 ├─► timeline of the linked incident + audit log                │ whitelisted fields only
                 └─► status_page_emails (outbox) ─► worker ─► subscribers      Next.js /status/<slug> (server-rendered)
```

## Data model (migration 0017)

| Table | Holds |
| --- | --- |
| `status_pages` | organization, globally unique `slug`, name, description, logo (PNG/JPEG/WebP bytes, ≤ 64 KB), support link, `published`, `auto_status`, `subscriptions_enabled` |
| `status_page_services` | which internal services the page shows, under which **public name** and description, in which order |
| `status_page_incidents` | public posts: `kind` incident or maintenance, `spi_<ULID>` public id, public title, impact, status, maintenance window, optional link to an internal incident |
| `status_page_incident_services` | which public services a post affects |
| `status_page_updates` | the dated messages under a post (status + text); the author is kept for the audit trail and never returned publicly |
| `status_page_subscribers` | email, confirmed / unsubscribed timestamps (double opt-in) |
| `status_page_emails` | outbox of subscriber emails (confirmation, update), delivered by the worker |

Database checks back up the API: slug format, impact and status per kind (an incident can't be
"completed", maintenance must have an end after its start), one post per internal incident per
page, one email per subscriber per update.

## Public service states

| State | Shown when |
| --- | --- |
| Operational | nothing below applies |
| Under maintenance | a published maintenance window affecting it is running, or (automatic status) the service is in maintenance mode on the Services page |
| Degraded performance | a published incident says so, or (automatic status) an open SEV3 incident, or a SEV1/SEV2 that is mitigated |
| Partial outage | a published incident says so, or (automatic status) an open SEV2 |
| Major outage | a published incident says so, or (automatic status) an open SEV1 |

The worst applicable state wins, and maintenance ranks below real problems, so an outage during a
maintenance window still shows as an outage. SEV4 incidents and resolved incidents have no public
effect. The page's banner is the worst state of its services.

**Automatic status** is a page setting, on by default. It lets the page react to an incident before
anyone has written a public post, but it shows the *state* only. The public API never returns the
incident's title, number, severity, alerts, notes or responders. With automatic status off, only
published posts change the page.

The 90-day bars and the uptime percentage use **published posts only**. Each day shows the worst
published impact on it. Uptime is the share of the 90 days without a published partial or major
outage, with overlapping posts counted once. An internal incident that was never published leaves
no mark on the history.

## Publishing

| Who | Can |
| --- | --- |
| Admins | create pages, edit settings, upload the logo, choose public services, publish, remove posts, see and remove subscribers, delete pages |
| Responders | publish incidents, schedule maintenance, post updates, edit a post's title and services |
| Observers of an incident | nothing about that incident (the same rule as every incident command) |

- **Incidents**: from the incident page (*Status page* card, with the incident's service already
  selected) or the page editor. A post has its own customer-facing title and impact (degraded,
  partial, major), and starts at *Investigating*. Later updates move it through *Identified*,
  *Monitoring* and *Resolved*, and can raise or lower the impact. A resolved incident can be reopened
  with a new update.
- **Maintenance**: title, message, start and end, affected services. It starts *Scheduled* (or *In
  progress* if the start has passed). The worker's sweeper moves it to *In progress* at the start time
  and to *Completed* at the end, and posts an automatic update at each step, exactly once. Responders
  can complete or cancel it early.
- Every post and update linked to an internal incident is written to that incident's **timeline**
  (`STATUS_PAGE_UPDATED`, part of the postmortem story) after the same `assertCanAct` check as any
  incident command. Every change is written to the **audit log** (`status_page.*`).
- Each update has an *Email subscribers* checkbox (on by default).

## Public endpoints

All are under `/api/public` (not `/api/v1`). They need no credentials and are rate-limited per client
IP. GET responses may be cached for 15 seconds (`Cache-Control: public`).

| Endpoint | Returns |
| --- | --- |
| `GET /status/:slug` | page (name, description, logo, support link), overall status, services with state + 90-day bars + uptime, active incidents, running and upcoming maintenance |
| `GET /status/:slug/incidents` | `active`, `maintenance`, `recentlyResolved` (last 7 days) |
| `GET /status/:slug/incidents/:id` | one post with every update (`id` is the `spi_…` public id) |
| `GET /status/:slug/history?before=` | finished posts by month, 90 days per page, `nextBefore` for the next page |
| `POST /status/:slug/subscribe` | `{ email }` → `202`, the same answer whether the address is new, pending or subscribed |
| `POST /status/:slug/subscribers/confirm` | `{ token }` from the confirmation email |
| `POST /status/:slug/subscribers/unsubscribe` | `{ token }` from any update email |

An unknown slug, an **unpublished** page, a post from another page and a malformed id all get the
same `404`.

### What can never appear

Every public response is built from an explicit list of fields (`toPublicPost` in
`apps/api/src/lib/status-posts.ts`, and the page view in `routes/status-public.ts`), not from table
rows, so a column added later can't leak. `apps/api/test/status-pages.test.ts` sets up an incident
with a secret title, a secret alert (host, customer, dedup key), a secret note, responders and an
unpublished second incident, publishes a post about the first, and checks that the output of every
public endpoint contains none of:

> internal incident titles · incident numbers · notes · alert titles and metadata · dedup keys ·
> internal service names and slugs · responder and author names · email addresses · severities ·
> internal statuses · organization, user or service ids

The test also checks that the published text is present.

## Subscribers

```
POST /subscribe ─► subscriber row (pending) + 'confirm' email (outbox) ─► worker
email link ─► /status/<slug>/confirm?token=… ─► click "Confirm" ─► POST /subscribers/confirm
update published (notify) ─► one 'update' email per confirmed subscriber (same transaction) ─► worker
```

- **Double opt-in**: nobody gets updates without clicking the confirmation link. The links only open
  a page; the change happens on a button click, so mail scanners that prefetch links can't confirm
  or unsubscribe anyone.
- **No address enumeration**: subscribing answers the same for every address. A confirmation goes out
  at most every 10 minutes per address, and subscribing is limited to 10 requests per IP per 15
  minutes.
- **Tokens**: confirm and unsubscribe links carry an HMAC token (`JWT_SECRET`, a purpose per link
  type) naming the subscriber and page, so no token is stored. Confirmation links expire after 7 days.
  A confirmation link issued before an unsubscribe doesn't re-subscribe. The worker signs the links
  and the API checks them, so both need the same `JWT_SECRET`. Without it the worker fails those
  emails instead of sending broken links.
- **Delivery** reuses the page email machinery: the `notifications` queue under the job name
  `deliver-status-email`, a lease, 5 attempts with backoff, the dead-letter queue (retry from the
  System page) and the sweeper re-driving lost jobs. Rows are re-checked at send time: someone who
  unsubscribed meanwhile, or a page that was unpublished, gets nothing (`skipped`).
- Update emails carry a `List-Unsubscribe` header, plain-text and escaped HTML bodies, and a subject
  stripped of line breaks (no header injection through a title).

## Web pages

| Path | Who | What |
| --- | --- | --- |
| `/status/<slug>` | anyone | the status page, server-rendered and refreshed every minute while open |
| `/status/<slug>/incidents/<id>` | anyone | one incident or maintenance window |
| `/status/<slug>/history` | anyone | past posts by month, 90-day bars, older pages |
| `/status/<slug>/confirm`, `/unsubscribe` | anyone | subscription links from emails |
| `/status-pages` | members | list; admins create pages |
| `/status-pages/<id>` | members | editor: incidents & maintenance, public services, settings, logo, subscribers |
| `/incidents/<n>` | members | *Status page* card: what customers were told, publish, post updates |

The public pages are a separate route tree from the console (`app/(console)/` vs `app/status/`):
they don't load the session check, navigation or live-update stream, and they talk to the API
without credentials. The Next.js server reads the public API at `API_INTERNAL_URL` (Docker:
`http://api:4000`), or `NEXT_PUBLIC_API_URL` when that is unset. Times are shown in UTC.

Logos are refused unless their bytes are a PNG, JPEG or WebP image, whatever the upload claims.
SVG, which can carry script, isn't accepted. The page serves the logo as a `data:` URL, which the
existing Content-Security-Policy (`img-src 'self' data:`) already allows. Support links must be
`https://` and open with `rel="noopener noreferrer"`.

## Tests

- `packages/shared/test/status-page.test.ts`: impact mapping, worst-state rules, maintenance
  windows and transitions, 90-day bars and uptime arithmetic, logo sniffing, slug / https / window
  validation, email escaping and subject line breaks.
- `apps/api/test/status-pages.test.ts`: admin-only configuration, slug rules and uniqueness, logo
  validation, organization isolation (pages, services, incidents and posts of another
  organization), automatic status through the incident lifecycle, publishing with timeline and
  audit, observers refused, maintenance, the leak test above, 404s for unpublished pages, double
  opt-in, unsubscribe, `notify: false`, rate limiting.
- `apps/worker/test/status-pages.test.ts`: confirmation and update emails (signed links,
  `List-Unsubscribe`, nothing internal, HTML escaped), skipping subscribers who left and unpublished
  pages, retries then `failed`, dead-lettering under the right organization, a missing secret, the
  sweeper re-driving lost jobs, maintenance starting and completing exactly once.
