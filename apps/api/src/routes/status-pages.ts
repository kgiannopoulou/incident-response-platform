import { Router, type Request } from "express";
import { postStatusUpdate, type PoolClient } from "@irp/database";
import {
  createStatusPageSchema,
  editPostSchema,
  incidentRef,
  isFinalPostStatus,
  MAINTENANCE_STATUSES,
  newStatusPagePostId,
  postUpdateSchema,
  PUBLIC_INCIDENT_STATUSES,
  PUBLIC_POST_STATUS_LABEL,
  publishIncidentSchema,
  scheduleMaintenanceSchema,
  sniffLogoType,
  STATUS_PAGE_LOGO_MAX_BYTES,
  STATUS_PAGE_POST_ID_PATTERN,
  statusPageLogoSchema,
  statusPageServicesSchema,
  updateStatusPageSchema,
  type PublicPostStatus,
} from "@irp/shared";
import type { Deps } from "../deps";
import { addTimeline, type IncidentRow } from "../domain/incidents";
import { assertCanAct } from "../domain/responders";
import { audit } from "../lib/audit";
import { requireAdmin } from "../lib/auth";
import { runTx, type Effects } from "../lib/effects";
import { HttpError, notFound, parseId } from "../lib/http";
import { loadPosts, toAdminPost } from "../lib/status-posts";

// Status page administration (signed in):
//
//   GET    /status-pages                         pages of the organization
//   POST   /status-pages                         create (admin)
//   GET    /status-pages/for-incident/:number    pages + posts linked to an internal incident
//   GET    /status-pages/:id                     page, services, posts, subscriber counts
//   PATCH  /status-pages/:id                     name, slug, description, published, ... (admin)
//   PUT    /status-pages/:id/logo                { dataUrl } PNG / JPEG / WebP (admin)
//   DELETE /status-pages/:id/logo                (admin)
//   PUT    /status-pages/:id/services            which services are public, names, order (admin)
//   DELETE /status-pages/:id                     (admin)
//   GET    /status-pages/:id/subscribers         (admin)
//   DELETE /status-pages/:id/subscribers/:sid    (admin)
//   POST   /status-pages/:id/incidents           publish a public incident (responders)
//   POST   /status-pages/:id/maintenance         announce maintenance (responders)
//   POST   /status-pages/:id/posts/:postId/updates   post an update (responders)
//   PATCH  /status-pages/:id/posts/:postId       edit title / affected services (responders)
//   DELETE /status-pages/:id/posts/:postId       take a post down (admin)
//
// Configuration is admin-only; any responder can publish and update posts.
// A post linked to an internal incident follows that incident's rules:
// observers of it can't publish about it, and every update is written to
// its timeline. Everything is audited.

type Db = Pick<PoolClient, "query">;

type PageRow = {
  id: number;
  organization_id: number;
  slug: string;
  name: string;
  description: string;
  logo: Buffer | null;
  logo_type: string | null;
  support_url: string | null;
  published: boolean;
  auto_status: boolean;
  subscriptions_enabled: boolean;
  created_at: Date;
  updated_at: Date;
};

async function pageInOrg(db: Db, id: number, orgId: number, lock = false) {
  const { rows } = await db.query<PageRow>(
    `SELECT * FROM status_pages WHERE id = $1 AND organization_id = $2${lock ? " FOR NO KEY UPDATE" : ""}`,
    [id, orgId]
  );
  if (!rows[0]) throw notFound("Status page");
  return rows[0];
}

const logoDataUrl = (p: Pick<PageRow, "logo" | "logo_type">) =>
  p.logo && p.logo_type ? `data:${p.logo_type};base64,${p.logo.toString("base64")}` : null;

function pageView(p: PageRow) {
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    description: p.description,
    logo: logoDataUrl(p),
    supportUrl: p.support_url,
    published: p.published,
    autoStatus: p.auto_status,
    subscriptionsEnabled: p.subscriptions_enabled,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
  };
}

// The page's own services among `ids` (status_page_services ids); anything
// else — another page's or another organization's — is a 400.
async function assertPageServices(db: Db, pageId: number, ids: number[]) {
  const unique = [...new Set(ids)];
  const { rows } = await db.query<{ id: number }>(`SELECT id FROM status_page_services WHERE status_page_id = $1 AND id = ANY($2)`, [
    pageId,
    unique,
  ]);
  if (rows.length !== unique.length) throw new HttpError(400, "Affected services must be services shown on this status page");
  return unique;
}

async function setAffected(db: Db, postId: number, serviceIds: number[]) {
  await db.query(`DELETE FROM status_page_incident_services WHERE status_page_incident_id = $1`, [postId]);
  await db.query(
    `INSERT INTO status_page_incident_services (status_page_incident_id, status_page_service_id) SELECT $1, unnest($2::int[])`,
    [postId, serviceIds]
  );
}

type PostRow = {
  id: number;
  public_id: string;
  kind: "incident" | "maintenance";
  incident_id: number | null;
  status: PublicPostStatus;
  title: string;
};

async function postOnPage(db: Db, pageId: number, publicId: string | string[] | undefined) {
  if (typeof publicId !== "string" || !STATUS_PAGE_POST_ID_PATTERN.test(publicId)) throw notFound("Post");
  const { rows } = await db.query<PostRow>(
    `SELECT id, public_id, kind, incident_id, status, title FROM status_page_incidents
     WHERE status_page_id = $1 AND public_id = $2 FOR NO KEY UPDATE`,
    [pageId, publicId]
  );
  if (!rows[0]) throw notFound("Post");
  return rows[0];
}

// The linked internal incident, row-locked, after the same "can this person
// change it" check as every incident command.
async function linkedIncident(db: PoolClient, incidentId: number, actor: { id: number }) {
  const { rows } = await db.query<IncidentRow>(`SELECT * FROM incidents WHERE id = $1 FOR UPDATE`, [incidentId]);
  if (!rows[0]) return null;
  await assertCanAct(db, rows[0], actor);
  return rows[0];
}

const actorOf = (req: Request) => ({ id: req.user!.id, name: req.user!.name });

async function noteOnTimeline(
  db: PoolClient,
  fx: Effects,
  incident: IncidentRow | null,
  page: PageRow,
  post: { public_id: string },
  status: PublicPostStatus,
  message: string,
  req: Request
) {
  if (!incident) return;
  await addTimeline(
    db,
    fx,
    incident,
    "STATUS_PAGE_UPDATED",
    `Status page "${page.name}" — ${PUBLIC_POST_STATUS_LABEL[status]}: ${message}`,
    actorOf(req),
    { statusPageId: page.id, post: post.public_id, status }
  );
}

export function statusPagesRouter(deps: Deps) {
  const router = Router();

  router.get("/", async (req, res) => {
    const { rows } = await deps.pool.query(
      `SELECT p.id, p.slug, p.name, p.description, p.published, p.auto_status AS "autoStatus",
              p.subscriptions_enabled AS "subscriptionsEnabled", p.updated_at AS "updatedAt",
              (SELECT count(*)::int FROM status_page_services s WHERE s.status_page_id = p.id) AS "serviceCount",
              (SELECT count(*)::int FROM status_page_subscribers s WHERE s.status_page_id = p.id
                 AND s.confirmed_at IS NOT NULL AND s.unsubscribed_at IS NULL) AS "subscriberCount",
              (SELECT count(*)::int FROM status_page_incidents i WHERE i.status_page_id = p.id
                 AND i.status IN ('investigating', 'identified', 'monitoring', 'in_progress')) AS "activePosts"
       FROM status_pages p WHERE p.organization_id = $1 ORDER BY p.name, p.id`,
      [req.user!.organizationId]
    );
    res.json({ statusPages: rows });
  });

  router.post("/", requireAdmin, async (req, res) => {
    const data = createStatusPageSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const page = await runTx(deps, async (db) => {
      const { rows } = await db
        .query<PageRow>(
          `INSERT INTO status_pages (organization_id, slug, name, description, created_by)
           VALUES ($1, $2, $3, $4, $5) RETURNING *`,
          [orgId, data.slug, data.name, data.description, req.user!.id]
        )
        .catch((err) => {
          if (err.code === "23505") throw new HttpError(409, "That status page URL is already taken");
          throw err;
        });
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.create",
        entityType: "status_page",
        entityId: rows[0].id,
        details: { slug: data.slug, name: data.name },
      });
      return rows[0];
    });
    res.status(201).json({ statusPage: pageView(page) });
  });

  // For the incident page: where this incident can be published, and what
  // already is.
  router.get("/for-incident/:number", async (req, res) => {
    const number = parseId(req.params.number, "Incident");
    const orgId = req.user!.organizationId;
    const { rows: incident } = await deps.pool.query<{ id: number; service_id: number | null }>(
      `SELECT id, service_id FROM incidents WHERE organization_id = $1 AND number = $2`,
      [orgId, number]
    );
    if (!incident[0]) throw new HttpError(404, `${incidentRef(number)} not found`);
    const { rows: pages } = await deps.pool.query(
      `SELECT p.id, p.slug, p.name, p.published,
              COALESCE((SELECT json_agg(json_build_object('id', s.id, 'serviceId', s.service_id, 'name', s.display_name) ORDER BY s.position, s.id)
                        FROM status_page_services s WHERE s.status_page_id = p.id), '[]') AS services
       FROM status_pages p WHERE p.organization_id = $1 ORDER BY p.name, p.id`,
      [orgId]
    );
    const posts = [];
    for (const page of pages) {
      const linked = await loadPosts(deps.pool, `i.incident_id = $2`, [page.id, incident[0].id]);
      posts.push(...linked.map((p) => ({ statusPageId: page.id, ...toAdminPost(p) })));
    }
    res.json({ incidentServiceId: incident[0].service_id, statusPages: pages, posts });
  });

  router.get("/:id", async (req, res) => {
    const page = await pageInOrg(deps.pool, parseId(req.params.id, "Status page"), req.user!.organizationId);
    const [{ rows: services }, posts, { rows: counts }] = await Promise.all([
      deps.pool.query(
        `SELECT sps.id, sps.service_id AS "serviceId", s.name AS "serviceName", sps.display_name AS "displayName",
                sps.description, sps.position, s.status AS "internalStatus"
         FROM status_page_services sps JOIN services s ON s.id = sps.service_id
         WHERE sps.status_page_id = $1 ORDER BY sps.position, sps.id`,
        [page.id]
      ),
      loadPosts(deps.pool, "true", [page.id], 100),
      deps.pool.query(
        `SELECT count(*) FILTER (WHERE confirmed_at IS NOT NULL AND unsubscribed_at IS NULL)::int AS confirmed,
                count(*) FILTER (WHERE confirmed_at IS NULL AND unsubscribed_at IS NULL)::int AS pending,
                count(*) FILTER (WHERE unsubscribed_at IS NOT NULL)::int AS unsubscribed
         FROM status_page_subscribers WHERE status_page_id = $1`,
        [page.id]
      ),
    ]);
    res.json({ statusPage: pageView(page), services, posts: posts.map(toAdminPost), subscribers: counts[0] });
  });

  router.patch("/:id", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const data = updateStatusPageSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const page = await runTx(deps, async (db, fx) => {
      await pageInOrg(db, id, orgId, true);
      const { rows } = await db
        .query<PageRow>(
          `UPDATE status_pages SET
             name = COALESCE($2, name), slug = COALESCE($3, slug), description = COALESCE($4, description),
             support_url = CASE WHEN $5 THEN $6 ELSE support_url END,
             published = COALESCE($7, published), auto_status = COALESCE($8, auto_status),
             subscriptions_enabled = COALESCE($9, subscriptions_enabled), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [
            id,
            data.name ?? null,
            data.slug ?? null,
            data.description ?? null,
            data.supportUrl !== undefined,
            data.supportUrl ?? null,
            data.published ?? null,
            data.autoStatus ?? null,
            data.subscriptionsEnabled ?? null,
          ]
        )
        .catch((err) => {
          if (err.code === "23505") throw new HttpError(409, "That status page URL is already taken");
          throw err;
        });
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.update",
        entityType: "status_page",
        entityId: id,
        details: data,
      });
      fx.publish(orgId, { type: "status_page.updated", statusPageId: id });
      return rows[0];
    });
    res.json({ statusPage: pageView(page) });
  });

  router.put("/:id/logo", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const { dataUrl } = statusPageLogoSchema.parse(req.body);
    const match = /^data:image\/[a-z+.-]+;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
    if (!match) throw new HttpError(400, "Upload the logo as a base64 data URL");
    const bytes = Buffer.from(match[1], "base64");
    if (bytes.length > STATUS_PAGE_LOGO_MAX_BYTES) throw new HttpError(400, "The logo must be at most 64 KB");
    // The bytes decide the type, not the data URL's claim: SVG and anything
    // that isn't a PNG / JPEG / WebP image is refused.
    const type = sniffLogoType(bytes);
    if (!type) throw new HttpError(400, "The logo must be a PNG, JPEG or WebP image");
    const page = await runTx(deps, async (db, fx) => {
      await pageInOrg(db, id, req.user!.organizationId, true);
      const { rows } = await db.query<PageRow>(
        `UPDATE status_pages SET logo = $2, logo_type = $3, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, bytes, type]
      );
      await audit(db, {
        organizationId: req.user!.organizationId,
        actorUserId: req.user!.id,
        action: "status_page.logo",
        entityType: "status_page",
        entityId: id,
        details: { type, bytes: bytes.length },
      });
      fx.publish(req.user!.organizationId, { type: "status_page.updated", statusPageId: id });
      return rows[0];
    });
    res.json({ statusPage: pageView(page) });
  });

  router.delete("/:id/logo", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    await runTx(deps, async (db) => {
      await pageInOrg(db, id, req.user!.organizationId, true);
      await db.query(`UPDATE status_pages SET logo = NULL, logo_type = NULL, updated_at = now() WHERE id = $1`, [id]);
      await audit(db, {
        organizationId: req.user!.organizationId,
        actorUserId: req.user!.id,
        action: "status_page.logo_remove",
        entityType: "status_page",
        entityId: id,
      });
    });
    res.status(204).end();
  });

  // Replaces the list of public services. Services that stay keep their
  // row (and so their place in existing posts); removed ones drop out of
  // posts too.
  router.put("/:id/services", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const { services } = statusPageServicesSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const serviceIds = services.map((s) => s.serviceId);
    if (new Set(serviceIds).size !== serviceIds.length) throw new HttpError(400, "Each service can appear once");
    await runTx(deps, async (db, fx) => {
      await pageInOrg(db, id, orgId, true);
      // Same-organization services only (a foreign id looks like a missing one).
      const { rows: found } = await db.query<{ id: number }>(`SELECT id FROM services WHERE id = ANY($1) AND organization_id = $2`, [
        serviceIds,
        orgId,
      ]);
      if (found.length !== serviceIds.length) throw notFound("Service");
      await db.query(`DELETE FROM status_page_services WHERE status_page_id = $1 AND NOT (service_id = ANY($2))`, [id, serviceIds]);
      for (const [position, s] of services.entries()) {
        await db.query(
          `INSERT INTO status_page_services (status_page_id, service_id, display_name, description, position)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (status_page_id, service_id) DO UPDATE
             SET display_name = EXCLUDED.display_name, description = EXCLUDED.description, position = EXCLUDED.position`,
          [id, s.serviceId, s.displayName, s.description, position]
        );
      }
      await db.query(`UPDATE status_pages SET updated_at = now() WHERE id = $1`, [id]);
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.services",
        entityType: "status_page",
        entityId: id,
        details: { services: services.map((s) => ({ serviceId: s.serviceId, displayName: s.displayName })) },
      });
      fx.publish(orgId, { type: "status_page.updated", statusPageId: id });
    });
    res.json({ ok: true });
  });

  router.delete("/:id", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    await runTx(deps, async (db) => {
      const page = await pageInOrg(db, id, req.user!.organizationId, true);
      await db.query(`DELETE FROM status_pages WHERE id = $1`, [id]);
      await audit(db, {
        organizationId: req.user!.organizationId,
        actorUserId: req.user!.id,
        action: "status_page.delete",
        entityType: "status_page",
        entityId: id,
        details: { slug: page.slug, name: page.name },
      });
    });
    res.status(204).end();
  });

  router.get("/:id/subscribers", requireAdmin, async (req, res) => {
    const page = await pageInOrg(deps.pool, parseId(req.params.id, "Status page"), req.user!.organizationId);
    const { rows } = await deps.pool.query(
      `SELECT id, email, created_at AS "createdAt", confirmed_at AS "confirmedAt", unsubscribed_at AS "unsubscribedAt",
              CASE WHEN unsubscribed_at IS NOT NULL THEN 'unsubscribed' WHEN confirmed_at IS NOT NULL THEN 'confirmed' ELSE 'pending' END AS state
       FROM status_page_subscribers WHERE status_page_id = $1 ORDER BY created_at DESC, id DESC LIMIT 500`,
      [page.id]
    );
    res.json({ subscribers: rows });
  });

  router.delete("/:id/subscribers/:subscriberId", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const subscriberId = parseId(req.params.subscriberId, "Subscriber");
    await runTx(deps, async (db) => {
      await pageInOrg(db, id, req.user!.organizationId);
      const { rowCount } = await db.query(`DELETE FROM status_page_subscribers WHERE id = $1 AND status_page_id = $2`, [subscriberId, id]);
      if (!rowCount) throw notFound("Subscriber");
      await audit(db, {
        organizationId: req.user!.organizationId,
        actorUserId: req.user!.id,
        action: "status_page.subscriber_remove",
        entityType: "status_page",
        entityId: id,
        details: { subscriberId },
      });
    });
    res.status(204).end();
  });

  // --- Posts ---------------------------------------------------------------

  router.post("/:id/incidents", async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const data = publishIncidentSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const post = await runTx(deps, async (db, fx) => {
      const page = await pageInOrg(db, id, orgId);
      const serviceIds = await assertPageServices(db, id, data.serviceIds);
      let incident: IncidentRow | null = null;
      if (data.incidentNumber !== undefined) {
        const { rows } = await db.query<{ id: number }>(`SELECT id FROM incidents WHERE organization_id = $1 AND number = $2`, [
          orgId,
          data.incidentNumber,
        ]);
        if (!rows[0]) throw new HttpError(404, `${incidentRef(data.incidentNumber)} not found`);
        incident = await linkedIncident(db, rows[0].id, req.user!);
      }
      const { rows } = await db
        .query<{ id: number; public_id: string }>(
          `INSERT INTO status_page_incidents (public_id, status_page_id, organization_id, kind, incident_id, title, impact, status, created_by)
           VALUES ($1, $2, $3, 'incident', $4, $5, $6, $7, $8) RETURNING id, public_id`,
          [newStatusPagePostId(), id, orgId, incident?.id ?? null, data.title, data.impact, data.status, req.user!.id]
        )
        .catch((err) => {
          if (err.code === "23505") throw new HttpError(409, "This incident is already published on this status page; post an update instead");
          throw err;
        });
      const created = rows[0];
      await setAffected(db, created.id, serviceIds);
      const { emailIds } = await postStatusUpdate(db, {
        postId: created.id,
        status: data.status,
        message: data.message,
        actorId: req.user!.id,
        notify: data.notify,
      });
      await noteOnTimeline(db, fx, incident, page, created, data.status, data.message, req);
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.incident_publish",
        entityType: "status_page",
        entityId: id,
        details: { post: created.public_id, incidentNumber: data.incidentNumber ?? null, title: data.title, impact: data.impact, status: data.status, emails: emailIds.length },
      });
      fx.deliverStatusEmails(emailIds);
      fx.publish(orgId, { type: "status_page.updated", statusPageId: id });
      const [loaded] = await loadPosts(db, `i.id = $2`, [id, created.id]);
      return toAdminPost(loaded);
    });
    res.status(201).json({ post });
  });

  router.post("/:id/maintenance", async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const data = scheduleMaintenanceSchema.parse(req.body);
    if (data.scheduledEnd <= new Date()) throw new HttpError(400, "The maintenance window must end in the future");
    const orgId = req.user!.organizationId;
    const post = await runTx(deps, async (db, fx) => {
      await pageInOrg(db, id, orgId);
      const serviceIds = await assertPageServices(db, id, data.serviceIds);
      // Already under way: it starts in progress (the worker would move it there anyway).
      const status: PublicPostStatus = data.scheduledStart <= new Date() ? "in_progress" : "scheduled";
      const { rows } = await db.query<{ id: number; public_id: string }>(
        `INSERT INTO status_page_incidents (public_id, status_page_id, organization_id, kind, title, impact, status,
                                            scheduled_start, scheduled_end, started_at, created_by)
         VALUES ($1, $2, $3, 'maintenance', $4, 'under_maintenance', $5, $6, $7, $6, $8) RETURNING id, public_id`,
        [newStatusPagePostId(), id, orgId, data.title, status, data.scheduledStart, data.scheduledEnd, req.user!.id]
      );
      const created = rows[0];
      await setAffected(db, created.id, serviceIds);
      const { emailIds } = await postStatusUpdate(db, {
        postId: created.id,
        status,
        message: data.message,
        actorId: req.user!.id,
        notify: data.notify,
      });
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.maintenance_schedule",
        entityType: "status_page",
        entityId: id,
        details: {
          post: created.public_id,
          title: data.title,
          scheduledStart: data.scheduledStart.toISOString(),
          scheduledEnd: data.scheduledEnd.toISOString(),
          emails: emailIds.length,
        },
      });
      fx.deliverStatusEmails(emailIds);
      fx.publish(orgId, { type: "status_page.updated", statusPageId: id });
      const [loaded] = await loadPosts(db, `i.id = $2`, [id, created.id]);
      return toAdminPost(loaded);
    });
    res.status(201).json({ post });
  });

  router.post("/:id/posts/:postId/updates", async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const data = postUpdateSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const post = await runTx(deps, async (db, fx) => {
      const page = await pageInOrg(db, id, orgId);
      const existing = await postOnPage(db, id, req.params.postId);
      const allowed: readonly string[] = existing.kind === "incident" ? PUBLIC_INCIDENT_STATUSES : MAINTENANCE_STATUSES;
      if (!allowed.includes(data.status)) {
        throw new HttpError(400, `A ${existing.kind} update's status is one of: ${allowed.join(", ")}`);
      }
      if (existing.kind === "maintenance" && data.impact) throw new HttpError(400, "Maintenance has no impact level");
      if (existing.kind === "maintenance" && isFinalPostStatus(existing.status)) {
        throw new HttpError(409, `This maintenance is ${existing.status}; schedule a new one instead`);
      }
      const incident = existing.incident_id ? await linkedIncident(db, existing.incident_id, req.user!) : null;
      const { emailIds } = await postStatusUpdate(db, {
        postId: existing.id,
        status: data.status,
        message: data.message,
        impact: data.impact,
        actorId: req.user!.id,
        notify: data.notify,
      });
      await noteOnTimeline(db, fx, incident, page, existing, data.status, data.message, req);
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.update_post",
        entityType: "status_page",
        entityId: id,
        details: { post: existing.public_id, from: existing.status, to: data.status, impact: data.impact ?? null, emails: emailIds.length },
      });
      fx.deliverStatusEmails(emailIds);
      fx.publish(orgId, { type: "status_page.updated", statusPageId: id });
      const [loaded] = await loadPosts(db, `i.id = $2`, [id, existing.id]);
      return toAdminPost(loaded);
    });
    res.status(201).json({ post });
  });

  router.patch("/:id/posts/:postId", async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const data = editPostSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    const post = await runTx(deps, async (db, fx) => {
      await pageInOrg(db, id, orgId);
      const existing = await postOnPage(db, id, req.params.postId);
      if (existing.incident_id) await linkedIncident(db, existing.incident_id, req.user!);
      if (data.title) await db.query(`UPDATE status_page_incidents SET title = $2, updated_at = now() WHERE id = $1`, [existing.id, data.title]);
      if (data.serviceIds) await setAffected(db, existing.id, await assertPageServices(db, id, data.serviceIds));
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.edit_post",
        entityType: "status_page",
        entityId: id,
        details: { post: existing.public_id, ...data },
      });
      fx.publish(orgId, { type: "status_page.updated", statusPageId: id });
      const [loaded] = await loadPosts(db, `i.id = $2`, [id, existing.id]);
      return toAdminPost(loaded);
    });
    res.json({ post });
  });

  // Takes a post off the public page entirely (published by mistake).
  router.delete("/:id/posts/:postId", requireAdmin, async (req, res) => {
    const id = parseId(req.params.id, "Status page");
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db, fx) => {
      await pageInOrg(db, id, orgId);
      const existing = await postOnPage(db, id, req.params.postId);
      await db.query(`DELETE FROM status_page_incidents WHERE id = $1`, [existing.id]);
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "status_page.delete_post",
        entityType: "status_page",
        entityId: id,
        details: { post: existing.public_id, title: existing.title },
      });
      fx.publish(orgId, { type: "status_page.updated", statusPageId: id });
    });
    res.status(204).end();
  });

  return router;
}
