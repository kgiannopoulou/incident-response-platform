import { Router, type Request } from "express";
import { ZodError } from "zod";
import { isDatabaseUnavailable } from "@irp/database";
import {
  alertPayloadSchema,
  createIntegrationSchema,
  INTEGRATION_ID_PATTERN,
  integrationWebhookPath,
  newIntegrationId,
  setIntegrationSecretSchema,
  updateIntegrationSchema,
  type IntegrationDeliveryOutcome,
  type IntegrationProvider,
  type NormalizedAlert,
} from "@irp/shared";
import { generateWebhookSecret } from "@irp/shared/crypto";
import type { Deps } from "../deps";
import { ingestAlert, type IngestResult, type IngestService } from "../domain/ingestion";
import { ADAPTERS } from "../integrations";
import { PayloadShapeError, sha256, type Adapter, type AdapterSettings, type InboundRequest } from "../integrations/types";
import { audit } from "../lib/audit";
import { requireAdmin } from "../lib/auth";
import { runTx } from "../lib/effects";
import { HttpError, notFound, parseId } from "../lib/http";

// Monitoring integrations.
//
// Receivers (no session; each request proves itself with the integration's
// secret, as its provider supports — see apps/api/src/integrations/*):
//
//   POST /integrations/prometheus/:integrationId   Alertmanager webhook_config
//   POST /integrations/grafana/:integrationId      Grafana webhook contact point
//   POST /integrations/sentry/:integrationId       Sentry internal integration
//   POST /integrations/github/:integrationId       GitHub "Workflow runs" webhook
//
//   unknown integration -> 404 | disabled -> 403 | bad secret/signature -> 401
//   not JSON -> 400 | not the provider's format -> 400 | nothing to do -> 200
//   alerts ingested -> 202 | Postgres down -> 503 + Retry-After (provider retries)
//
// Each normalized alert goes through ingestAlert(), the pipeline behind
// POST /alerts: same dedup keys, maintenance, rules, correlation, paging.
// There is no second way to create an incident.
//
// Admin API (session, admin role), mounted at /admin/integrations:
//
//   GET    /                     integrations + last delivery result
//   POST   /                     create; returns the secret ONCE
//   PATCH  /:id                  name, service, routing, severity, config, enabled
//   DELETE /:id
//   POST   /:id/rotate-secret    generate a new secret, returned once
//   PUT    /:id/secret           set the secret (Sentry's client secret)
//   POST   /:id/test             verify + normalize a signed sample; ingests nothing
//   GET    /:id/deliveries       the last 100 requests and what happened

type IntegrationRow = {
  id: number;
  organization_id: number;
  public_id: string;
  provider: IntegrationProvider;
  service_id: number;
  route_by_service: boolean;
  default_severity: AdapterSettings["defaultSeverity"];
  config: AdapterSettings["config"];
  secret: string;
  enabled: boolean;
};

type DeliveryResult = {
  deduplicationKey: string;
  action: NormalizedAlert["action"];
  service: string;
  decision?: IngestResult["decision"];
  incidentNumber?: number | null;
  replayed?: boolean;
  title?: string;
  severity?: NormalizedAlert["severity"];
};

type Outcome = {
  status: number;
  outcome: IntegrationDeliveryOutcome;
  event: string;
  message: string;
  results: DeliveryResult[];
};

const DELIVERIES_KEPT = 100;

export function integrationReceiverRouter(deps: Deps) {
  const router = Router();

  router.post("/:provider/:integrationId", async (req, res) => {
    const started = performance.now();
    const provider = req.params.provider as IntegrationProvider;
    if (!Object.hasOwn(ADAPTERS, provider)) throw notFound("Integration provider");
    const adapter = ADAPTERS[provider];

    const ip = req.ip ?? "unknown";
    if (await deps.rateLimiter.isBlocked(ip)) {
      res.setHeader("Retry-After", "60");
      throw new HttpError(429, "Too many failed authentication attempts; try again in a minute");
    }

    const integration = await loadIntegration(deps, req.params.integrationId, adapter.provider);
    if (!integration) {
      await deps.rateLimiter.recordAuthFailure(ip);
      throw notFound("Integration");
    }

    const inbound = inboundFrom(req);
    let outcome: Outcome;
    try {
      outcome = await handleDelivery(deps, integration, adapter, inbound, { dryRun: false });
    } catch (err) {
      // Nothing (or only part of a batch) was committed. 5xx tells the
      // provider to retry; alerts that did commit carry idempotency keys
      // when the provider sends a delivery id, so a retry won't double them.
      const unavailable = isDatabaseUnavailable(err);
      if (!unavailable) console.error(`[integrations] ${adapter.provider} delivery failed:`, err);
      await recordDelivery(deps, integration, inbound, adapter, {
        status: unavailable ? 503 : 500,
        outcome: "failed",
        event: "unknown",
        message: unavailable ? "Database unavailable; the provider should retry" : "Internal error while ingesting",
        results: [],
      }, started);
      throw err;
    }
    if (outcome.status === 401) await deps.rateLimiter.recordAuthFailure(ip);
    await recordDelivery(deps, integration, inbound, adapter, outcome, started);

    if (outcome.status >= 400) {
      res.status(outcome.status).json({ error: outcome.message });
      return;
    }
    res.status(outcome.status).json({
      integration: integration.public_id,
      event: outcome.event,
      status: outcome.outcome,
      message: outcome.message,
      alerts: outcome.results,
    });
  });

  return router;
}

function inboundFrom(req: Request): InboundRequest {
  // app.ts parses this path with express.raw, so the signature is checked
  // over the exact bytes the provider signed.
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  return { rawBody, header: (name) => req.get(name) ?? undefined };
}

async function loadIntegration(deps: Deps, publicId: string | string[] | undefined, provider: IntegrationProvider) {
  if (typeof publicId !== "string" || !INTEGRATION_ID_PATTERN.test(publicId)) return null;
  const { rows } = await deps.pool.query<IntegrationRow>(
    `SELECT id, organization_id, public_id, provider, service_id, route_by_service, default_severity, config, secret, enabled
     FROM integrations WHERE public_id = $1 AND provider = $2`,
    [publicId, provider]
  );
  return rows[0] ?? null;
}

const settingsOf = (i: IntegrationRow): AdapterSettings => ({
  publicId: i.public_id,
  defaultSeverity: i.default_severity,
  config: i.config ?? {},
});

// The receiver pipeline: enabled → authentic → JSON → provider format →
// normalized alerts → ingestion. dryRun stops before ingestion ("Send test").
async function handleDelivery(
  deps: Deps,
  integration: IntegrationRow,
  adapter: Adapter,
  inbound: InboundRequest,
  { dryRun }: { dryRun: boolean }
): Promise<Outcome> {
  const reject = (status: number, message: string, event = "unknown"): Outcome => ({ status, outcome: "rejected", event, message, results: [] });

  if (!integration.enabled && !dryRun) return reject(403, "Integration is disabled");

  const verified = adapter.verify(inbound, integration.secret);
  if (!verified.ok) return reject(401, verified.reason);

  let json: unknown;
  try {
    json = JSON.parse(inbound.rawBody.toString("utf8"));
  } catch {
    return reject(400, "Malformed JSON body");
  }
  const parsed = adapter.schema.safeParse(json);
  if (!parsed.success) return reject(400, `Not a valid ${adapter.provider} webhook payload: ${describeIssues(parsed.error)}`);

  let normalized;
  try {
    normalized = adapter.normalize(parsed.data, inbound, settingsOf(integration));
  } catch (err) {
    if (err instanceof PayloadShapeError) return reject(400, `Not a valid ${adapter.provider} webhook payload: ${err.message}`);
    throw err;
  }
  const { event } = normalized;
  if (normalized.alerts.length === 0) {
    return { status: 200, outcome: dryRun ? "test" : "ignored", event, message: normalized.ignored ?? "Nothing to do", results: [] };
  }

  const services = new ServiceResolver(deps, integration);
  const deliveryId = adapter.deliveryId(inbound);
  const results: DeliveryResult[] = [];

  for (const [index, alert] of normalized.alerts.entries()) {
    const service = await services.resolve(alert.service);
    // The common format, validated exactly like a POST /alerts body.
    let payload;
    try {
      payload = alertPayloadSchema.parse({
        action: alert.action,
        title: alert.title,
        description: alert.description,
        severity: alert.severity,
        source: alert.source,
        deduplicationKey: alert.deduplicationKey,
        metadata: { ...stripUndefined(alert.metadata), integration: integration.public_id },
      });
    } catch (err) {
      if (err instanceof ZodError) return reject(400, `Alert ${index + 1} could not be normalized: ${describeIssues(err)}`, event);
      throw err;
    }
    const base: DeliveryResult = { deduplicationKey: payload.deduplicationKey!, action: alert.action, service: service.slug };
    if (dryRun) {
      results.push({ ...base, title: payload.title, severity: payload.severity });
      continue;
    }
    const idempotency = idempotencyFor(adapter.provider, alert, deliveryId, index);
    const ingested = await ingestAlert(deps, service, null, payload, idempotency, integration.id);
    results.push({
      ...base,
      decision: ingested.decision,
      incidentNumber: ingested.incident?.number ?? null,
      ...(ingested.replayed ? { replayed: true } : {}),
    });
  }

  if (dryRun) {
    return { status: 200, outcome: "test", event, message: `Signature valid; ${results.length} alert(s) would be ingested`, results };
  }
  const replayed = results.filter((r) => r.replayed).length;
  return {
    status: 202,
    outcome: "accepted",
    event,
    message: summarize(results) + (replayed ? ` (${replayed} replayed from an earlier delivery)` : ""),
    results,
  };
}

function summarize(results: DeliveryResult[]) {
  const counts = new Map<string, number>();
  for (const r of results) counts.set(r.decision ?? "ok", (counts.get(r.decision ?? "ok") ?? 0) + 1);
  return [...counts].map(([decision, n]) => `${n} ${decision.replace("_", " ")}`).join(", ");
}

// Idempotency-Key for one normalized alert: the adapter's, or one derived
// from the provider's delivery id. requestHash is the key's own hash, so a
// redelivery whose body differs in volatile fields is still a replay.
function idempotencyFor(provider: IntegrationProvider, alert: NormalizedAlert, deliveryId: string | undefined, index: number) {
  const raw = alert.idempotencyKey ?? (deliveryId ? `${provider}:${deliveryId}:${index}` : undefined);
  if (!raw) return undefined;
  const key = raw.length <= 255 && /^[!-~]+$/.test(raw) ? raw : `${provider}:${sha256(raw)}`;
  return { key, requestHash: sha256(key) };
}

// Which service an alert goes to: the integration's own, unless it routes by
// service and the alert names another service of the same organization.
class ServiceResolver {
  private cache = new Map<string, IngestService | null>();
  private fallback?: IngestService;
  constructor(
    private deps: Deps,
    private integration: IntegrationRow
  ) {}

  private async query(where: string, value: number | string) {
    const { rows } = await this.deps.pool.query<IngestService>(
      `SELECT id, organization_id, name, slug, status, auto_resolve FROM services
       WHERE organization_id = $1 AND ${where} = $2`,
      [this.integration.organization_id, value]
    );
    return rows[0] ?? null;
  }

  async resolve(hint: string | undefined): Promise<IngestService> {
    if (this.integration.route_by_service && hint) {
      const slug = hint.toLowerCase();
      if (!this.cache.has(slug)) this.cache.set(slug, await this.query("slug", slug));
      const routed = this.cache.get(slug);
      if (routed) return routed;
    }
    this.fallback ??= (await this.query("id", this.integration.service_id)) ?? undefined;
    if (!this.fallback) throw new Error(`Integration ${this.integration.id} points at a missing service`);
    return this.fallback;
  }
}

function describeIssues(err: ZodError) {
  return err.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
    .join("; ");
}

const stripUndefined = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// Best effort: the log must never turn an accepted delivery into a failure.
async function recordDelivery(deps: Deps, integration: IntegrationRow, inbound: InboundRequest, adapter: Adapter, o: Outcome, started: number) {
  try {
    await deps.pool.query(
      `INSERT INTO integration_deliveries (integration_id, organization_id, delivery_id, event, outcome, http_status, message, results, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        integration.id,
        integration.organization_id,
        adapter.deliveryId(inbound)?.slice(0, 200) ?? null,
        o.event.slice(0, 200),
        o.outcome,
        o.status,
        o.message.slice(0, 1000),
        JSON.stringify(o.results),
        Math.round(performance.now() - started),
      ]
    );
    await deps.pool.query(
      `DELETE FROM integration_deliveries WHERE integration_id = $1 AND id <= (
         SELECT id FROM integration_deliveries WHERE integration_id = $1 ORDER BY id DESC OFFSET $2 LIMIT 1)`,
      [integration.id, DELIVERIES_KEPT]
    );
  } catch (err) {
    console.error("[integrations] could not record delivery:", (err as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Admin API
// ---------------------------------------------------------------------------

const INTEGRATION_COLUMNS = `i.id, i.public_id, i.provider, i.name, i.service_id, s.name AS service_name, s.slug AS service_slug,
  i.route_by_service, i.default_severity, i.config, i.enabled, i.created_at, i.secret_rotated_at,
  right(i.secret, 4) AS secret_hint,
  (SELECT json_build_object('outcome', d.outcome, 'httpStatus', d.http_status, 'event', d.event, 'message', d.message, 'at', d.received_at)
   FROM integration_deliveries d WHERE d.integration_id = i.id ORDER BY d.id DESC LIMIT 1) AS last_delivery,
  (SELECT count(*)::int FROM integration_deliveries d WHERE d.integration_id = i.id AND d.outcome IN ('rejected', 'failed')
     AND d.received_at > now() - interval '24 hours') AS failures_24h,
  (SELECT count(*)::int FROM alerts a WHERE a.integration_id = i.id AND a.received_at > now() - interval '24 hours') AS alerts_24h`;

const withPath = <T extends { provider: IntegrationProvider; public_id: string }>(row: T) => ({
  ...row,
  webhook_path: integrationWebhookPath(row.provider, row.public_id),
});

// Fireline-generated secrets reuse the webhook-secret format: 192 random bits.
const generateSecret = () => generateWebhookSecret().replace(/^whsec_/, "fl_int_");

export function integrationsAdminRouter(deps: Deps) {
  const router = Router();
  router.use(requireAdmin);

  const fetchOne = async (orgId: number, id: number) => {
    const { rows } = await deps.pool.query(
      `SELECT ${INTEGRATION_COLUMNS} FROM integrations i JOIN services s ON s.id = i.service_id
       WHERE i.id = $1 AND i.organization_id = $2`,
      [id, orgId]
    );
    if (!rows[0]) throw notFound("Integration");
    return withPath(rows[0]);
  };

  const assertService = async (orgId: number, serviceId: number) => {
    const { rowCount } = await deps.pool.query(`SELECT 1 FROM services WHERE id = $1 AND organization_id = $2`, [serviceId, orgId]);
    if (!rowCount) throw new HttpError(400, "Unknown service");
  };

  router.get("/", async (req, res) => {
    const { rows } = await deps.pool.query(
      `SELECT ${INTEGRATION_COLUMNS} FROM integrations i JOIN services s ON s.id = i.service_id
       WHERE i.organization_id = $1 ORDER BY i.id`,
      [req.user!.organizationId]
    );
    res.json({ integrations: rows.map(withPath) });
  });

  router.post("/", async (req, res) => {
    const data = createIntegrationSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    await assertService(orgId, data.serviceId);
    const secret = data.secret ?? generateSecret();
    const id = await runTx(deps, async (db) => {
      const { rows } = await db.query(
        `INSERT INTO integrations (organization_id, public_id, provider, name, service_id, route_by_service, default_severity, config, secret, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [orgId, newIntegrationId(), data.provider, data.name, data.serviceId, data.routeByService, data.defaultSeverity, JSON.stringify(data.config), secret, req.user!.id]
      );
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: "integration.create",
        entityType: "integration",
        entityId: rows[0].id,
        details: { provider: data.provider, name: data.name, serviceId: data.serviceId, secretSupplied: Boolean(data.secret) },
      });
      return rows[0].id as number;
    });
    // The only response that contains the secret (unless rotated later).
    res.status(201).json({ integration: await fetchOne(orgId, id), secret });
  });

  router.patch("/:id", async (req, res) => {
    const id = parseId(req.params.id, "Integration");
    const data = updateIntegrationSchema.parse(req.body);
    const orgId = req.user!.organizationId;
    if (data.serviceId) await assertService(orgId, data.serviceId);
    await runTx(deps, async (db) => {
      const { rowCount } = await db.query(
        `UPDATE integrations SET
           name = COALESCE($3, name),
           service_id = COALESCE($4, service_id),
           route_by_service = COALESCE($5, route_by_service),
           default_severity = COALESCE($6, default_severity),
           config = COALESCE($7, config),
           enabled = COALESCE($8, enabled)
         WHERE id = $1 AND organization_id = $2`,
        [id, orgId, data.name ?? null, data.serviceId ?? null, data.routeByService ?? null, data.defaultSeverity ?? null, data.config ? JSON.stringify(data.config) : null, data.enabled ?? null]
      );
      if (!rowCount) throw notFound("Integration");
      await audit(db, { organizationId: orgId, actorUserId: req.user!.id, action: "integration.update", entityType: "integration", entityId: id, details: data });
    });
    res.json({ integration: await fetchOne(orgId, id) });
  });

  router.delete("/:id", async (req, res) => {
    const id = parseId(req.params.id, "Integration");
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db) => {
      const { rows } = await db.query(`DELETE FROM integrations WHERE id = $1 AND organization_id = $2 RETURNING provider, name`, [id, orgId]);
      if (!rows[0]) throw notFound("Integration");
      await audit(db, { organizationId: orgId, actorUserId: req.user!.id, action: "integration.delete", entityType: "integration", entityId: id, details: rows[0] });
    });
    res.status(204).end();
  });

  const replaceSecret = async (req: Request, secret: string, supplied: boolean) => {
    const id = parseId(req.params.id, "Integration");
    const orgId = req.user!.organizationId;
    await runTx(deps, async (db) => {
      const { rowCount } = await db.query(
        `UPDATE integrations SET secret = $3, secret_rotated_at = now() WHERE id = $1 AND organization_id = $2`,
        [id, orgId, secret]
      );
      if (!rowCount) throw notFound("Integration");
      await audit(db, {
        organizationId: orgId,
        actorUserId: req.user!.id,
        action: supplied ? "integration.set_secret" : "integration.rotate_secret",
        entityType: "integration",
        entityId: id,
      });
    });
    return fetchOne(orgId, id);
  };

  // A new secret takes effect immediately: update the provider right after.
  router.post("/:id/rotate-secret", async (req, res) => {
    const secret = generateSecret();
    res.json({ integration: await replaceSecret(req, secret, false), secret });
  });

  router.put("/:id/secret", async (req, res) => {
    const { secret } = setIntegrationSecretSchema.parse(req.body);
    res.json({ integration: await replaceSecret(req, secret, true) });
  });

  // Signs a realistic sample notification with the stored secret and runs it
  // through verification and normalization. Nothing is ingested; the
  // delivery log shows it as "test".
  router.post("/:id/test", async (req, res) => {
    const id = parseId(req.params.id, "Integration");
    const orgId = req.user!.organizationId;
    const { rows } = await deps.pool.query<IntegrationRow>(
      `SELECT id, organization_id, public_id, provider, service_id, route_by_service, default_severity, config, secret, enabled
       FROM integrations WHERE id = $1 AND organization_id = $2`,
      [id, orgId]
    );
    const integration = rows[0];
    if (!integration) throw notFound("Integration");
    const adapter = ADAPTERS[integration.provider];
    const settings = settingsOf(integration);
    const sample = adapter.sample(settings);
    const body = JSON.stringify(sample.body);
    const headers = Object.fromEntries(
      Object.entries({ "Content-Type": "application/json", ...sample.headers, ...adapter.sign(body, integration.secret) }).map(([k, v]) => [k.toLowerCase(), v])
    );
    const inbound: InboundRequest = { rawBody: Buffer.from(body), header: (name) => headers[name.toLowerCase()] };
    const started = performance.now();
    const outcome = await handleDelivery(deps, integration, adapter, inbound, { dryRun: true });
    await recordDelivery(deps, integration, inbound, adapter, { ...outcome, outcome: outcome.status < 400 ? "test" : outcome.outcome }, started);
    res.json({ ok: outcome.status < 400, event: outcome.event, message: outcome.message, alerts: outcome.results, sample: { headers, body: sample.body } });
  });

  router.get("/:id/deliveries", async (req, res) => {
    const id = parseId(req.params.id, "Integration");
    const { rows } = await deps.pool.query(
      `SELECT d.id, d.delivery_id, d.event, d.outcome, d.http_status, d.message, d.results, d.duration_ms, d.received_at
       FROM integration_deliveries d JOIN integrations i ON i.id = d.integration_id
       WHERE d.integration_id = $1 AND i.organization_id = $2
       ORDER BY d.id DESC LIMIT ${DELIVERIES_KEPT}`,
      [id, req.user!.organizationId]
    );
    res.json({ deliveries: rows });
  });

  return router;
}
