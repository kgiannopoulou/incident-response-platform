import { z } from "zod";
import { clip, DEDUP_KEY_MAX, DESCRIPTION_MAX, mapSeverity, TITLE_MAX, type NormalizedAlert } from "@irp/shared";
import {
  asString,
  bearerMatches,
  hmacHex,
  sha256,
  verifyHexHmac,
  type Adapter,
  type AdapterSettings,
  type InboundRequest,
  type Normalized,
} from "./types";

// Prometheus Alertmanager and Grafana Alerting send the same webhook shape
// (Grafana's is Alertmanager's "version 4" plus a few URLs and values):
//
//   { "version": "4", "status": "firing", "receiver": "fireline",
//     "groupLabels": {...}, "commonLabels": {...}, "externalURL": "...",
//     "alerts": [ { "status": "firing" | "resolved",
//                   "labels": { "alertname": "HighErrorRate", "severity": "critical", "service": "checkout-api", ... },
//                   "annotations": { "summary": "...", "description": "...", "runbook_url": "..." },
//                   "startsAt": "...", "endsAt": "...", "generatorURL": "...", "fingerprint": "c5f0..." } ] }
//
// One notification carries a group of alerts; each becomes one Fireline
// alert. A "resolved" alert resolves by the same deduplication key, so the
// incident auto-resolves when the service has auto-resolve on.
//
// Repeat notifications (Alertmanager's repeat_interval) and retries carry no
// delivery id, and are deliberately not de-duplicated by idempotency: they
// go through the normal dedup path and join the open incident, and if the
// incident was closed while the alert still fires, a repeat opens a new one.

const labelMap = z.record(z.string(), z.string());

const amAlert = z.looseObject({
  status: z.enum(["firing", "resolved"]),
  labels: labelMap,
  annotations: labelMap.default({}),
  startsAt: z.string().optional(),
  endsAt: z.string().optional(),
  generatorURL: z.string().optional(),
  fingerprint: z.string().optional(),
  // Grafana only
  silenceURL: z.string().optional(),
  dashboardURL: z.string().optional(),
  panelURL: z.string().optional(),
  valueString: z.string().optional(),
  values: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const alertmanagerPayload = z.looseObject({
  version: z.string().optional(),
  status: z.enum(["firing", "resolved"]),
  receiver: z.string().optional(),
  groupKey: z.string().optional(),
  truncatedAlerts: z.number().int().optional(),
  groupLabels: labelMap.default({}),
  commonLabels: labelMap.default({}),
  commonAnnotations: labelMap.default({}),
  externalURL: z.string().optional(),
  alerts: z.array(amAlert).min(1).max(500),
  // Grafana only
  title: z.string().optional(),
  orgId: z.number().optional(),
});
type AlertmanagerPayload = z.infer<typeof alertmanagerPayload>;
type AmAlert = AlertmanagerPayload["alerts"][number];

// Alertmanager's fingerprint is a hash of the label set; recompute one when
// a sender omits it so firing and resolved still meet on the same key.
const fingerprintOf = (alert: AmAlert) =>
  alert.fingerprint?.trim() ||
  sha256(
    JSON.stringify(
      Object.keys(alert.labels)
        .sort()
        .map((k) => [k, alert.labels[k]])
    )
  ).slice(0, 16);

function normalizeAlert(provider: "prometheus" | "grafana", payload: AlertmanagerPayload, alert: AmAlert, settings: AdapterSettings): NormalizedAlert {
  const labels = alert.labels;
  const annotations = alert.annotations;
  const alertname = asString(labels.alertname) ?? asString(payload.groupLabels.alertname) ?? "Alert";
  const summary = asString(annotations.summary) ?? asString(annotations.title);
  const title = summary && summary !== alertname ? `${alertname}: ${summary}` : alertname;
  const description = [asString(annotations.description) ?? asString(annotations.message), alert.valueString && `Values: ${alert.valueString}`]
    .filter(Boolean)
    .join("\n\n");
  // An explicit key wins: lets a rule author group several label sets
  // (instances, pods) into one incident.
  const explicitKey = asString(labels.dedup_key) ?? asString(annotations.dedup_key);
  const deduplicationKey = clip(explicitKey ?? `${provider}:${fingerprintOf(alert)}`, DEDUP_KEY_MAX);

  return {
    action: alert.status === "resolved" ? "resolve" : "trigger",
    service: asString(labels.service),
    title: clip(title, TITLE_MAX),
    description: clip(description, DESCRIPTION_MAX),
    severity: mapSeverity(labels.severity ?? labels.priority, settings.defaultSeverity),
    source: provider,
    deduplicationKey,
    metadata: {
      labels,
      annotations,
      startsAt: alert.startsAt,
      endsAt: alert.status === "resolved" ? alert.endsAt : undefined,
      generatorURL: alert.generatorURL,
      fingerprint: alert.fingerprint,
      runbookURL: annotations.runbook_url,
      receiver: payload.receiver,
      externalURL: payload.externalURL,
      ...(provider === "grafana"
        ? { dashboardURL: alert.dashboardURL, panelURL: alert.panelURL, silenceURL: alert.silenceURL, values: alert.values ?? undefined }
        : {}),
    },
  };
}

function normalize(provider: "prometheus" | "grafana") {
  return (payload: AlertmanagerPayload, _req: InboundRequest, settings: AdapterSettings): Normalized => ({
    event: `${provider === "prometheus" ? "alertmanager" : "grafana"}.${payload.status}`,
    alerts: payload.alerts.map((a) => normalizeAlert(provider, payload, a, settings)),
  });
}

function sampleBody(provider: "prometheus" | "grafana") {
  const startsAt = new Date(Date.now() - 120_000).toISOString();
  const alert = {
    status: "firing",
    labels: { alertname: "HighErrorRate", severity: "critical", service: "checkout-api", instance: "checkout-7d9f:8080", job: "checkout" },
    annotations: {
      summary: "5xx rate above 5% for 5 minutes",
      description: "checkout-api is answering 7.2% of requests with a 5xx status.",
      runbook_url: "https://runbooks.example.com/checkout/high-error-rate",
    },
    startsAt,
    endsAt: "0001-01-01T00:00:00Z",
    generatorURL: "http://prometheus:9090/graph?g0.expr=job%3Acheckout_5xx%3Arate5m+%3E+0.05",
    fingerprint: "c5f0a1b2d3e4f567",
  };
  const common = {
    version: "4",
    status: "firing",
    receiver: "fireline",
    groupKey: '{}:{alertname="HighErrorRate"}',
    truncatedAlerts: 0,
    groupLabels: { alertname: "HighErrorRate" },
    commonLabels: alert.labels,
    commonAnnotations: alert.annotations,
  };
  if (provider === "prometheus") return { ...common, externalURL: "http://alertmanager:9093", alerts: [alert] };
  return {
    ...common,
    externalURL: "http://grafana:3000/",
    orgId: 1,
    title: "[FIRING:1] HighErrorRate checkout-api",
    state: "alerting",
    message: "**Firing**\n\nValue: B=0.072",
    alerts: [
      {
        ...alert,
        dashboardURL: "http://grafana:3000/d/checkout",
        panelURL: "http://grafana:3000/d/checkout?viewPanel=4",
        silenceURL: "http://grafana:3000/alerting/silence/new",
        values: { B: 0.072 },
        valueString: "[ var='B' labels={service=checkout-api} value=0.072 ]",
      },
    ],
  };
}

// Prometheus Alertmanager can't sign requests; it sends a bearer token
// (webhook_configs[].http_config.authorization.credentials).
export const prometheusAdapter: Adapter<AlertmanagerPayload> = {
  provider: "prometheus",
  verify(req, secret) {
    const header = req.header("authorization");
    if (!header) return { ok: false, reason: "Missing Authorization: Bearer <secret> header" };
    return bearerMatches(header, secret) ? { ok: true } : { ok: false, reason: "Invalid bearer secret" };
  },
  deliveryId: () => undefined,
  schema: alertmanagerPayload,
  normalize: normalize("prometheus"),
  sample: () => ({ headers: {}, body: sampleBody("prometheus") }),
  sign: (_body, secret) => ({ Authorization: `Bearer ${secret}` }),
};

// Grafana contact point "Webhook": either the HMAC signature option
// (header X-Grafana-Alerting-Signature = hex HMAC-SHA256 of the body; with a
// timestamp header configured, of "<timestamp>:<body>") or an Authorization
// header with the secret as bearer credentials.
export const GRAFANA_SIGNATURE_HEADER = "x-grafana-alerting-signature";
export const GRAFANA_TIMESTAMP_HEADER = "x-grafana-alerting-timestamp";
const GRAFANA_TOLERANCE_SECONDS = 300;

export const grafanaAdapter: Adapter<AlertmanagerPayload> = {
  provider: "grafana",
  verify(req, secret, now = Math.floor(Date.now() / 1000)) {
    const signature = req.header(GRAFANA_SIGNATURE_HEADER);
    if (signature) {
      const timestamp = req.header(GRAFANA_TIMESTAMP_HEADER);
      if (timestamp !== undefined) {
        const ts = Number(timestamp);
        if (!Number.isInteger(ts) || Math.abs(now - ts) > GRAFANA_TOLERANCE_SECONDS) {
          return { ok: false, reason: "Signature timestamp missing or outside the 5-minute window" };
        }
        const signed = Buffer.concat([Buffer.from(`${timestamp}:`), req.rawBody]);
        return verifyHexHmac(secret, signed, signature) ? { ok: true } : { ok: false, reason: "Invalid signature" };
      }
      return verifyHexHmac(secret, req.rawBody, signature) ? { ok: true } : { ok: false, reason: "Invalid signature" };
    }
    const header = req.header("authorization");
    if (header) return bearerMatches(header, secret) ? { ok: true } : { ok: false, reason: "Invalid bearer secret" };
    return { ok: false, reason: "Missing X-Grafana-Alerting-Signature (or Authorization) header" };
  },
  deliveryId: () => undefined,
  schema: alertmanagerPayload,
  normalize: normalize("grafana"),
  sample: () => ({ headers: {}, body: sampleBody("grafana") }),
  sign: (body, secret, now = Math.floor(Date.now() / 1000)) => ({
    "X-Grafana-Alerting-Timestamp": String(now),
    "X-Grafana-Alerting-Signature": hmacHex(secret, `${now}:${body}`),
  }),
};
