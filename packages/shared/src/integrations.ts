import { z } from "zod";
import { ALERT_SEVERITIES, type AlertSeverity } from "./domain";
import { ulid } from "./ids";

// Monitoring integrations: providers that send their own webhook formats.
// Browser-safe (the web app's Integrations page imports this); the
// adapters that parse and verify payloads live in apps/api/src/integrations.

export const INTEGRATION_PROVIDERS = ["prometheus", "grafana", "sentry", "github"] as const;
export type IntegrationProvider = (typeof INTEGRATION_PROVIDERS)[number];

export const INTEGRATION_PROVIDER_LABEL: Record<IntegrationProvider, string> = {
  prometheus: "Prometheus Alertmanager",
  grafana: "Grafana Alerting",
  sentry: "Sentry",
  github: "GitHub Actions",
};

// How each provider proves a request is genuine.
export const INTEGRATION_AUTH: Record<IntegrationProvider, string> = {
  prometheus: "Authorization: Bearer <secret>",
  grafana: "HMAC-SHA256 signature (X-Grafana-Alerting-Signature) or Authorization: Bearer <secret>",
  sentry: "HMAC-SHA256 signature (Sentry-Hook-Signature) with the integration's client secret",
  github: "HMAC-SHA256 signature (X-Hub-Signature-256) with the webhook secret",
};

export const INTEGRATION_DELIVERY_OUTCOMES = ["accepted", "ignored", "rejected", "failed", "test"] as const;
export type IntegrationDeliveryOutcome = (typeof INTEGRATION_DELIVERY_OUTCOMES)[number];

export const newIntegrationId = () => `int_${ulid()}`;
export const INTEGRATION_ID_PATTERN = /^int_[0-9A-HJKMNP-TV-Z]{26}$/;

// ---------------------------------------------------------------------------
// The common alert format. Every adapter turns a provider notification into
// zero or more of these; the API then feeds each one to the same pipeline
// as POST /alerts (alertPayloadSchema → ingestAlert).
// ---------------------------------------------------------------------------
export type NormalizedAlert = {
  action: "trigger" | "resolve";
  // A service slug the payload names (Alertmanager/Grafana label "service",
  // Sentry project slug, GitHub repository name). Used only when the
  // integration routes by service; otherwise its configured service wins.
  service?: string;
  title: string;
  description: string;
  severity: AlertSeverity;
  source: string; // "prometheus", "grafana", "sentry", "github-actions"
  deduplicationKey: string;
  metadata: Record<string, unknown>;
  // Identifies this notification of this alert, so a provider's redelivery
  // is replayed, not recorded twice. Passed to the ingestion pipeline as an
  // Idempotency-Key. When an adapter leaves it out, the route derives one
  // from the provider's delivery id (X-GitHub-Delivery, Sentry Request-ID).
  idempotencyKey?: string;
};

const SEVERITY_WORDS: Record<string, AlertSeverity> = {
  critical: "critical",
  crit: "critical",
  fatal: "critical",
  emergency: "critical",
  page: "critical",
  p1: "critical",
  sev1: "critical",
  high: "high",
  error: "high",
  major: "high",
  p2: "high",
  sev2: "high",
  warning: "warning",
  warn: "warning",
  minor: "warning",
  medium: "warning",
  p3: "warning",
  sev3: "warning",
  info: "info",
  informational: "info",
  low: "info",
  debug: "info",
  none: "info",
  p4: "info",
  p5: "info",
  sev4: "info",
};

// Maps the words monitoring tools use ("critical", "error", "warn", "P2",
// "sev1", Sentry "fatal") onto Fireline's four alert severities.
export function mapSeverity(value: unknown, fallback: AlertSeverity): AlertSeverity {
  if (typeof value !== "string") return fallback;
  return SEVERITY_WORDS[value.trim().toLowerCase()] ?? fallback;
}

// alertPayloadSchema's limits, applied by the adapters so a long Sentry
// message is shortened rather than rejected.
export const clip = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max - 1) + "…");
export const TITLE_MAX = 500;
export const DESCRIPTION_MAX = 5000;
export const DEDUP_KEY_MAX = 255;

// ---------------------------------------------------------------------------
// Admin API bodies
// ---------------------------------------------------------------------------

const githubConfig = z
  .object({
    // Only failures on these branches page. Empty: the repository's default branch.
    branches: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
    // Workflow names to watch. Empty: all workflows.
    workflows: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  })
  .strict();

export const integrationConfigSchema = z
  .object({
    branches: githubConfig.shape.branches.optional(),
    workflows: githubConfig.shape.workflows.optional(),
  })
  .strict();
export type IntegrationConfig = z.infer<typeof integrationConfigSchema>;

// A secret supplied by the admin (Sentry generates its own client secret;
// for the others Fireline generates one but a pasted value is accepted).
export const integrationSecretSchema = z
  .string()
  .trim()
  .min(16, "Secrets must be at least 16 characters")
  .max(200)
  .regex(/^[!-~]+$/, "Secrets are printable ASCII without spaces");

export const createIntegrationSchema = z.object({
  provider: z.enum(INTEGRATION_PROVIDERS),
  name: z.string().trim().min(1).max(100),
  serviceId: z.number().int().positive(),
  routeByService: z.boolean().default(false),
  defaultSeverity: z.enum(ALERT_SEVERITIES).default("high"),
  config: integrationConfigSchema.default({}),
  // Omit to have Fireline generate one.
  secret: integrationSecretSchema.optional(),
});

export const updateIntegrationSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  serviceId: z.number().int().positive().optional(),
  routeByService: z.boolean().optional(),
  defaultSeverity: z.enum(ALERT_SEVERITIES).optional(),
  config: integrationConfigSchema.optional(),
  enabled: z.boolean().optional(),
});

export const setIntegrationSecretSchema = z.object({ secret: integrationSecretSchema });

export const integrationWebhookPath = (provider: IntegrationProvider, publicId: string) =>
  `/api/v1/integrations/${provider}/${publicId}`;
