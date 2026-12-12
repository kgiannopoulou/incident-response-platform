import { Router, type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { PoolClient } from "@irp/database";
import {
  maintenanceActive,
  overallStatusText,
  publicServiceStatus,
  serviceHistory,
  STATUS_PAGE_POST_ID_PATTERN,
  STATUS_PAGE_SLUG_PATTERN,
  SUBSCRIBER_CONFIRM_PURPOSE,
  SUBSCRIBER_UNSUBSCRIBE_PURPOSE,
  subscribeSchema,
  subscriberTokenSchema,
  worstPublicStatus,
  type IncidentSeverity,
  type IncidentStatus,
  type MaintenanceStatus,
  type PublicServiceStatus,
  type PublicStatusPage,
  type ServiceStatus,
} from "@irp/shared";
import { verifyToken } from "@irp/shared/crypto";
import type { Deps } from "../deps";
import { runTx } from "../lib/effects";
import { HttpError } from "../lib/http";
import { loadPosts, toPublicPost, type PostRow } from "../lib/status-posts";

// The public status page API (no authentication):
//
//   GET  /api/public/status/:slug                    current state: services, active incidents, maintenance
//   GET  /api/public/status/:slug/incidents          active, upcoming and recently resolved posts
//   GET  /api/public/status/:slug/incidents/:id      one post with all its updates
//   GET  /api/public/status/:slug/history            older posts by month + 90-day bars per service
//   POST /api/public/status/:slug/subscribe          { email } -> confirmation email (double opt-in)
//   POST /api/public/status/:slug/subscribers/confirm      { token }
//   POST /api/public/status/:slug/subscribers/unsubscribe  { token }
//
// Only what an admin or responder explicitly published leaves through here:
// the page's own fields, the services an admin put on it (under their public
// names), and posts written for customers. Internal incidents contribute at
// most a coarse service state (and only with automatic status on) — never a
// title, number, note, responder, alert or id. Every response is built from
// whitelisted fields (toPublicPost, below), not from table rows.
//
// An unpublished or unknown page is the same 404.

type PageRow = {
  id: number;
  organization_id: number;
  name: string;
  slug: string;
  description: string;
  logo: Buffer | null;
  logo_type: string | null;
  support_url: string | null;
  auto_status: boolean;
  subscriptions_enabled: boolean;
};

type Db = Pick<PoolClient, "query">;

const NOT_FOUND = "Status page not found";
const HISTORY_DAYS = 90;
const RECENT_DAYS = 7;

async function publishedPage(db: Db, slug: string | string[] | undefined) {
  if (typeof slug !== "string" || !STATUS_PAGE_SLUG_PATTERN.test(slug)) throw new HttpError(404, NOT_FOUND);
  const { rows } = await db.query<PageRow>(
    `SELECT id, organization_id, name, slug, description, logo, logo_type, support_url, auto_status, subscriptions_enabled
     FROM status_pages WHERE slug = $1 AND published`,
    [slug]
  );
  if (!rows[0]) throw new HttpError(404, NOT_FOUND);
  return rows[0];
}

type ServiceRow = { id: number; service_id: number; display_name: string; description: string; internal_status: ServiceStatus };

async function pageServices(db: Db, page: PageRow) {
  // Joined on the page's organization too: a service can only ever show on
  // its own organization's page, even if a row pointed elsewhere.
  const { rows } = await db.query<ServiceRow>(
    `SELECT sps.id, sps.service_id, sps.display_name, sps.description, s.status AS internal_status
     FROM status_page_services sps JOIN services s ON s.id = sps.service_id AND s.organization_id = $2
     WHERE sps.status_page_id = $1
     ORDER BY sps.position, sps.id`,
    [page.id, page.organization_id]
  );
  return rows;
}

// Open internal incidents per service: severity and state only.
async function openIncidentsByService(db: Db, page: PageRow, serviceIds: number[]) {
  const map = new Map<number, { severity: IncidentSeverity; status: IncidentStatus }[]>();
  if (!page.auto_status || serviceIds.length === 0) return map;
  const { rows } = await db.query<{ service_id: number; severity: IncidentSeverity; status: IncidentStatus }>(
    `SELECT service_id, severity, status FROM incidents
     WHERE organization_id = $1 AND service_id = ANY($2) AND status <> 'resolved'`,
    [page.organization_id, serviceIds]
  );
  for (const r of rows) map.set(r.service_id, [...(map.get(r.service_id) ?? []), { severity: r.severity, status: r.status }]);
  return map;
}

const isMaintenance = (p: PostRow) => p.kind === "maintenance";
const maintenanceInput = (p: PostRow) => ({
  status: p.status as MaintenanceStatus,
  scheduledStart: new Date(p.scheduled_start!),
  scheduledEnd: new Date(p.scheduled_end!),
});
const upcomingOrActive = (p: PostRow, now: Date) =>
  isMaintenance(p) && (p.status === "scheduled" || p.status === "in_progress") && new Date(p.scheduled_end!) > now;

// Posts within the 90-day history window (plus anything still open).
const HISTORY_WINDOW = `i.status NOT IN ('resolved', 'completed', 'cancelled')
  OR COALESCE(i.resolved_at, i.scheduled_end, i.started_at) >= now() - interval '${HISTORY_DAYS} days'`;

// The time span a post affected its services, for the 90-day bars. A
// cancelled maintenance, or one that hasn't started, never did.
function affectedSpan(p: PostRow, now: Date): { impact: PublicServiceStatus; from: Date; to: Date | null } | null {
  if (isMaintenance(p)) {
    const start = new Date(p.scheduled_start!);
    if (p.status === "cancelled" || start > now) return null;
    const end = p.resolved_at ? new Date(p.resolved_at) : new Date(p.scheduled_end!);
    return { impact: "under_maintenance", from: start, to: end < now ? end : null };
  }
  return { impact: p.impact as PublicServiceStatus, from: new Date(p.started_at), to: p.resolved_at ? new Date(p.resolved_at) : null };
}

async function currentState(db: Db, page: PageRow): Promise<PublicStatusPage> {
  const now = new Date();
  const services = await pageServices(db, page);
  const [incidents, posts] = await Promise.all([
    openIncidentsByService(db, page, services.map((s) => s.service_id)),
    loadPosts(db, HISTORY_WINDOW, [page.id], 1000),
  ]);
  const active = posts.filter((p) => p.kind === "incident" && p.status !== "resolved");
  const maintenance = posts.filter((p) => upcomingOrActive(p, now));

  const publicServices = services.map((s) => {
    const affects = (p: PostRow) => p.affected.some((a) => a.id === s.id);
    const status = publicServiceStatus({
      autoStatus: page.auto_status,
      internalStatus: s.internal_status,
      openIncidents: incidents.get(s.service_id) ?? [],
      publishedImpacts: active.filter(affects).map((p) => p.impact as PublicServiceStatus),
      inMaintenance: maintenance.some((p) => affects(p) && maintenanceActive(maintenanceInput(p), now)),
    });
    const spans = posts
      .filter(affects)
      .map((p) => affectedSpan(p, now))
      .filter((x) => x !== null);
    return { name: s.display_name, description: s.description, status, ...serviceHistory(spans, now, HISTORY_DAYS) };
  });
  const indicator = worstPublicStatus(publicServices.map((s) => s.status));
  return {
    page: {
      name: page.name,
      slug: page.slug,
      description: page.description,
      logo: page.logo && page.logo_type ? `data:${page.logo_type};base64,${page.logo.toString("base64")}` : null,
      supportUrl: page.support_url,
      subscriptionsEnabled: page.subscriptions_enabled,
    },
    status: { indicator, description: overallStatusText(indicator) },
    services: publicServices,
    activeIncidents: active.map(toPublicPost),
    // Soonest first.
    maintenance: maintenance.map(toPublicPost).reverse(),
    generatedAt: now.toISOString(),
  };
}

// Public pages may be cached briefly by browsers and CDNs; they change at
// the pace of human-written updates.
function publicCache(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("Cache-Control", "public, max-age=15, stale-while-revalidate=30");
  next();
}

function noStore(_req: Request, res: Response, next: NextFunction) {
  res.setHeader("Cache-Control", "no-store");
  next();
}

export function publicStatusRouter(deps: Deps) {
  const router = Router();
  // Per client IP (there are no credentials here); the library's default
  // key handles IPv6 subnets.
  router.use(
    rateLimit({
      windowMs: 60_000,
      limit: deps.floodGuardPerMinute ?? 1200,
      standardHeaders: "draft-8",
      legacyHeaders: false,
      handler: (_req, res) => {
        res.status(429).json({ error: "Too many requests; slow down" });
      },
    })
  );

  // Subscribing sends an email, so it is limited per client IP.
  const subscribeLimit = rateLimit({
    windowMs: 15 * 60_000,
    limit: deps.statusSubscribeLimit ?? 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: "Too many subscription requests; try again later" });
    },
  });

  router.get("/status/:slug", publicCache, async (req, res) => {
    const page = await publishedPage(deps.pool, req.params.slug);
    res.json(await currentState(deps.pool, page));
  });

  router.get("/status/:slug/incidents", publicCache, async (req, res) => {
    const page = await publishedPage(deps.pool, req.params.slug);
    const now = new Date();
    const posts = await loadPosts(
      deps.pool,
      `i.status NOT IN ('resolved', 'completed', 'cancelled')
       OR COALESCE(i.resolved_at, i.started_at) >= now() - interval '${RECENT_DAYS} days'`,
      [page.id]
    );
    res.json({
      active: posts.filter((p) => p.kind === "incident" && p.status !== "resolved").map(toPublicPost),
      maintenance: posts.filter((p) => upcomingOrActive(p, now)).map(toPublicPost).reverse(),
      recentlyResolved: posts.filter((p) => !(p.kind === "incident" && p.status !== "resolved") && !upcomingOrActive(p, now)).map(toPublicPost),
    });
  });

  router.get("/status/:slug/incidents/:id", publicCache, async (req, res) => {
    const page = await publishedPage(deps.pool, req.params.slug);
    const id = req.params.id;
    if (typeof id !== "string" || !STATUS_PAGE_POST_ID_PATTERN.test(id)) throw new HttpError(404, "Incident not found");
    const [post] = await loadPosts(deps.pool, `i.public_id = $2`, [page.id, id]);
    if (!post) throw new HttpError(404, "Incident not found");
    res.json({ incident: toPublicPost(post) });
  });

  // Finished posts, newest first, in 90-day pages: ?before=<ISO date>
  // (default now) returns those that started in the 90 days before it, and
  // nextBefore for the page after (null when there is nothing older).
  router.get("/status/:slug/history", publicCache, async (req, res) => {
    const page = await publishedPage(deps.pool, req.params.slug);
    const raw = req.query.before;
    const before = raw === undefined ? new Date() : new Date(String(raw));
    if (Number.isNaN(before.getTime()) || typeof raw === "object") throw new HttpError(400, "before must be a date");
    const since = new Date(before.getTime() - HISTORY_DAYS * 86_400_000);
    const posts = await loadPosts(
      deps.pool,
      `i.status IN ('resolved', 'completed', 'cancelled') AND COALESCE(i.scheduled_start, i.started_at) < $2
       AND COALESCE(i.scheduled_start, i.started_at) >= $3`,
      [page.id, before, since],
      1000
    );
    const { rows: older } = await deps.pool.query(
      `SELECT 1 FROM status_page_incidents WHERE status_page_id = $1 AND COALESCE(scheduled_start, started_at) < $2 LIMIT 1`,
      [page.id, since]
    );
    const months = new Map<string, ReturnType<typeof toPublicPost>[]>();
    for (const p of posts) {
      const month = new Date(p.scheduled_start ?? p.started_at).toISOString().slice(0, 7);
      months.set(month, [...(months.get(month) ?? []), toPublicPost(p)]);
    }
    const state = await currentState(deps.pool, page);
    res.json({
      page: state.page,
      services: state.services.map(({ name, days, uptimePercent }) => ({ name, days, uptimePercent })),
      months: [...months].map(([month, items]) => ({ month, incidents: items })),
      nextBefore: older[0] ? since.toISOString() : null,
    });
  });

  // Double opt-in. The answer is the same whether the address is new,
  // pending or already subscribed, so the endpoint can't be used to find out
  // who subscribes. A confirmation email goes out at most every 10 minutes
  // per address.
  router.post("/status/:slug/subscribe", noStore, subscribeLimit, async (req, res) => {
    const page = await publishedPage(deps.pool, req.params.slug);
    if (!page.subscriptions_enabled) throw new HttpError(403, "This status page doesn't offer email updates");
    const { email } = subscribeSchema.parse(req.body);
    await runTx(deps, async (db, fx) => {
      const { rows } = await db.query<{ id: number; confirmed_at: Date | null; unsubscribed_at: Date | null; recently_sent: boolean }>(
        `INSERT INTO status_page_subscribers (status_page_id, email) VALUES ($1, $2)
         ON CONFLICT (status_page_id, lower(email)) DO UPDATE SET email = status_page_subscribers.email
         RETURNING id, confirmed_at, unsubscribed_at,
                   COALESCE(confirmation_sent_at > now() - interval '10 minutes', false) AS recently_sent`,
        [page.id, email]
      );
      const sub = rows[0];
      const alreadySubscribed = sub.confirmed_at && !sub.unsubscribed_at;
      if (alreadySubscribed || sub.recently_sent) return;
      await db.query(`UPDATE status_page_subscribers SET confirmation_sent_at = now() WHERE id = $1`, [sub.id]);
      const { rows: email_ } = await db.query<{ id: number }>(
        `INSERT INTO status_page_emails (organization_id, subscriber_id, kind) VALUES ($1, $2, 'confirm') RETURNING id`,
        [page.organization_id, sub.id]
      );
      fx.deliverStatusEmails([email_[0].id]);
    });
    res.status(202).json({ ok: true, message: "Check your inbox for a confirmation link." });
  });

  router.post("/status/:slug/subscribers/confirm", noStore, async (req, res) => {
    const page = await publishedPage(deps.pool, req.params.slug);
    const { token } = subscriberTokenSchema.parse(req.body);
    const claims = verifyToken<{ s: number; p: number; iat: number }>(deps.jwtSecret, SUBSCRIBER_CONFIRM_PURPOSE, token);
    if (!claims || claims.p !== page.id) throw new HttpError(400, "This confirmation link is invalid or has expired. Subscribe again.");
    // A confirmation link from before an unsubscribe doesn't re-subscribe.
    const { rowCount } = await deps.pool.query(
      `UPDATE status_page_subscribers
       SET confirmed_at = CASE WHEN confirmed_at IS NULL OR unsubscribed_at IS NOT NULL THEN now() ELSE confirmed_at END,
           unsubscribed_at = NULL
       WHERE id = $1 AND status_page_id = $2 AND (unsubscribed_at IS NULL OR unsubscribed_at < to_timestamp($3 / 1000.0))`,
      [claims.s, page.id, claims.iat]
    );
    if (!rowCount) throw new HttpError(400, "This confirmation link is no longer valid. Subscribe again.");
    res.json({ ok: true, message: `You will receive ${page.name} status updates by email.` });
  });

  router.post("/status/:slug/subscribers/unsubscribe", noStore, async (req, res) => {
    const page = await publishedPage(deps.pool, req.params.slug);
    const { token } = subscriberTokenSchema.parse(req.body);
    const claims = verifyToken<{ s: number; p: number }>(deps.jwtSecret, SUBSCRIBER_UNSUBSCRIBE_PURPOSE, token);
    if (!claims || claims.p !== page.id) throw new HttpError(400, "This unsubscribe link is invalid");
    await deps.pool.query(
      `UPDATE status_page_subscribers SET unsubscribed_at = COALESCE(unsubscribed_at, now())
       WHERE id = $1 AND status_page_id = $2`,
      [claims.s, page.id]
    );
    res.json({ ok: true, message: `You won't receive ${page.name} status updates any more.` });
  });

  return router;
}
