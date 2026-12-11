import { z } from "zod";
import { clip, DESCRIPTION_MAX, mapSeverity, TITLE_MAX, type NormalizedAlert } from "@irp/shared";
import { hmacHex, PayloadShapeError, verifyHexHmac, type Adapter, type AdapterSettings, type InboundRequest, type Normalized } from "./types";

// Sentry integration-platform webhooks (an Internal Integration with
// "Alert Rule Action" and/or the issue / error resources subscribed):
//
//   Sentry-Hook-Resource:  issue | event_alert | error | metric_alert | installation
//   Sentry-Hook-Signature: hex HMAC-SHA256(client secret, raw body)
//   Request-ID:            unique per request
//
//   issue        created / unresolved → trigger;  resolved → resolve;  assigned / archived / ignored → nothing
//   event_alert  triggered            → trigger (an issue alert rule fired)
//   error        created              → trigger
//   metric_alert critical / warning   → trigger;  resolved → resolve
//
// Issue, event and error notifications for the same Sentry issue share the
// key "sentry:issue:<id>", so they group into one incident and a "resolved"
// in Sentry resolves it here.

const project = z.looseObject({ id: z.union([z.string(), z.number()]).optional(), slug: z.string().optional(), name: z.string().optional() });

const issue = z.looseObject({
  id: z.union([z.string(), z.number()]).transform(String),
  shortId: z.string().optional(),
  title: z.string().min(1),
  culprit: z.string().nullable().optional(),
  level: z.string().optional(),
  status: z.string().optional(),
  permalink: z.string().nullable().optional(),
  web_url: z.string().optional(),
  project: project.optional(),
  count: z.union([z.string(), z.number()]).optional(),
  userCount: z.number().optional(),
  firstSeen: z.string().optional(),
  lastSeen: z.string().optional(),
});

const event = z.looseObject({
  event_id: z.string().optional(),
  issue_id: z.union([z.string(), z.number()]).transform(String),
  title: z.string().min(1),
  culprit: z.string().nullable().optional(),
  level: z.string().optional(),
  message: z.string().optional(),
  environment: z.string().nullable().optional(),
  release: z.string().nullable().optional(),
  web_url: z.string().optional(),
  issue_url: z.string().optional(),
  project: z.union([z.string(), z.number()]).optional(),
  tags: z.array(z.tuple([z.string(), z.string()])).optional(),
});

const metricAlert = z.looseObject({
  id: z.union([z.string(), z.number()]).transform(String),
  title: z.string().optional(),
  alert_rule: z.looseObject({ id: z.union([z.string(), z.number()]).transform(String), name: z.string() }).optional(),
});

export const sentryPayload = z.looseObject({
  action: z.string().min(1),
  installation: z.looseObject({ uuid: z.string() }).optional(),
  data: z.looseObject({
    issue: issue.optional(),
    event: event.optional(),
    error: event.optional(),
    metric_alert: metricAlert.optional(),
    triggered_rule: z.string().optional(),
    description_text: z.string().optional(),
    description_title: z.string().optional(),
    web_url: z.string().optional(),
  }),
});
type SentryPayload = z.infer<typeof sentryPayload>;
type SentryEvent = z.infer<typeof event>;


const tag = (e: SentryEvent, name: string) => e.tags?.find(([k]) => k === name)?.[1];

function fromEvent(e: SentryEvent, settings: AdapterSettings, extra: Record<string, unknown>): NormalizedAlert {
  return {
    action: "trigger",
    title: clip(e.title, TITLE_MAX),
    description: clip([e.culprit && `In ${e.culprit}`, e.message && e.message !== e.title ? e.message : null].filter(Boolean).join("\n\n"), DESCRIPTION_MAX),
    severity: mapSeverity(e.level, settings.defaultSeverity),
    source: "sentry",
    deduplicationKey: `sentry:issue:${e.issue_id}`,
    metadata: {
      eventId: e.event_id,
      issueId: e.issue_id,
      level: e.level,
      environment: e.environment ?? tag(e, "environment"),
      release: e.release ?? tag(e, "release"),
      url: e.web_url ?? e.issue_url,
      ...extra,
    },
  };
}

function normalize(payload: SentryPayload, req: InboundRequest, settings: AdapterSettings): Normalized {
  const resource = req.header("sentry-hook-resource") ?? "unknown";
  const event = `${resource}.${payload.action}`;
  const { data } = payload;
  const ignore = (why: string): Normalized => ({ event, alerts: [], ignored: why });

  switch (resource) {
    case "issue": {
      const i = data.issue;
      if (!i) throw new PayloadShapeError("issue webhook without data.issue");
      if (!["created", "unresolved", "resolved"].includes(payload.action)) return ignore(`Issue ${payload.action}: nothing to do`);
      const alert: NormalizedAlert = {
        action: payload.action === "resolved" ? "resolve" : "trigger",
        service: i.project?.slug,
        title: clip(i.title, TITLE_MAX),
        description: clip(
          [i.culprit && `In ${i.culprit}`, payload.action === "unresolved" ? "Regression: the issue came back after being resolved." : null]
            .filter(Boolean)
            .join("\n\n"),
          DESCRIPTION_MAX
        ),
        severity: mapSeverity(i.level, settings.defaultSeverity),
        source: "sentry",
        deduplicationKey: `sentry:issue:${i.id}`,
        metadata: {
          issueId: i.id,
          shortId: i.shortId,
          level: i.level,
          project: i.project?.slug,
          url: i.web_url ?? i.permalink ?? undefined,
          count: i.count,
          userCount: i.userCount,
          firstSeen: i.firstSeen,
          lastSeen: i.lastSeen,
        },
      };
      return { event, alerts: [alert] };
    }
    case "event_alert": {
      if (!data.event) throw new PayloadShapeError("event_alert webhook without data.event");
      return { event, alerts: [fromEvent(data.event, settings, { rule: data.triggered_rule })] };
    }
    case "error": {
      if (!data.error) throw new PayloadShapeError("error webhook without data.error");
      return { event, alerts: [fromEvent(data.error, settings, {})] };
    }
    case "metric_alert": {
      const m = data.metric_alert;
      if (!m) throw new PayloadShapeError("metric_alert webhook without data.metric_alert");
      if (!["critical", "warning", "resolved"].includes(payload.action)) return ignore(`Metric alert ${payload.action}: nothing to do`);
      const ruleId = m.alert_rule?.id ?? m.id;
      const title = data.description_title ?? m.title ?? m.alert_rule?.name ?? "Sentry metric alert";
      return {
        event,
        alerts: [
          {
            action: payload.action === "resolved" ? "resolve" : "trigger",
            title: clip(title, TITLE_MAX),
            description: clip(data.description_text ?? "", DESCRIPTION_MAX),
            severity: payload.action === "critical" ? "critical" : payload.action === "warning" ? "warning" : settings.defaultSeverity,
            source: "sentry",
            deduplicationKey: `sentry:metric:${ruleId}`,
            metadata: { metricAlertId: m.id, ruleId, ruleName: m.alert_rule?.name, url: data.web_url },
          },
        ],
      };
    }
    case "installation":
      return ignore(`Installation ${payload.action}`);
    default:
      return ignore(`Sentry resource "${resource}" is not handled`);
  }
}


export const sentryAdapter: Adapter<SentryPayload> = {
  provider: "sentry",
  verify(req, secret) {
    const signature = req.header("sentry-hook-signature");
    if (!signature) return { ok: false, reason: "Missing Sentry-Hook-Signature header" };
    return verifyHexHmac(secret, req.rawBody, signature) ? { ok: true } : { ok: false, reason: "Invalid signature" };
  },
  deliveryId: (req) => req.header("request-id"),
  schema: sentryPayload,
  normalize,
  sample: () => ({
    headers: { "Sentry-Hook-Resource": "issue", "Request-ID": crypto.randomUUID() },
    body: {
      action: "created",
      installation: { uuid: "7a485448-a9e2-4c85-8a3c-4f44175783c9" },
      data: {
        issue: {
          id: "1170820242",
          shortId: "CHECKOUT-API-3F",
          title: "TimeoutError: payment gateway did not respond within 5000ms",
          culprit: "checkout.payments.authorize",
          level: "error",
          status: "unresolved",
          web_url: "https://sentry.io/organizations/acme/issues/1170820242/",
          project: { id: "1", slug: "checkout-api", name: "checkout-api" },
          count: "48",
          userCount: 31,
          firstSeen: new Date(Date.now() - 180_000).toISOString(),
          lastSeen: new Date().toISOString(),
        },
      },
      actor: { type: "application", id: "sentry", name: "Sentry" },
    },
  }),
  sign: (body, secret) => ({ "Sentry-Hook-Signature": hmacHex(secret, body), "Sentry-Hook-Timestamp": String(Math.floor(Date.now() / 1000)) }),
};

