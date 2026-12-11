import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { z } from "zod";
import type { AlertSeverity, IntegrationConfig, IntegrationProvider, NormalizedAlert } from "@irp/shared";

// One adapter per monitoring provider. An adapter is pure: it verifies a
// request against the integration's secret and converts the provider's JSON
// into Fireline's common alert format. It never touches the database —
// routes/integrations.ts feeds its output to the normal ingestion pipeline.

export type InboundRequest = {
  rawBody: Buffer;
  header(name: string): string | undefined;
};

export type AdapterSettings = {
  publicId: string;
  defaultSeverity: AlertSeverity;
  config: IntegrationConfig;
};

export type Verification = { ok: true } | { ok: false; reason: string };

export type Normalized = {
  // What arrived, for the delivery log: "workflow_run.completed", "alertmanager.firing".
  event: string;
  alerts: NormalizedAlert[];
  // Set when a valid notification deliberately produces no alert (a
  // successful build, a Sentry "assigned" action, GitHub's ping).
  ignored?: string;
};

export type Adapter<P = unknown> = {
  provider: IntegrationProvider;
  verify(req: InboundRequest, secret: string, now?: number): Verification;
  // The provider's delivery id; a redelivery of the same request repeats it.
  deliveryId(req: InboundRequest): string | undefined;
  // Shape check: anything else is a 400, not a guess.
  schema: z.ZodType<P>;
  normalize(payload: P, req: InboundRequest, settings: AdapterSettings): Normalized;
  // A realistic sample notification for "Send test" (and the docs).
  sample(settings: AdapterSettings): { headers: Record<string, string>; body: unknown };
  // Headers that make `body` pass verify() with `secret` (tests, "Send test",
  // scripts/send-integration-sample.mjs).
  sign(body: string, secret: string, now?: number): Record<string, string>;
};

// ---------------------------------------------------------------------------
// Verification helpers. Comparisons are constant-time over equal-length
// buffers so a mismatch doesn't leak how many leading bytes were right.
// ---------------------------------------------------------------------------

export function safeEqual(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export const hmacHex = (secret: string, data: Buffer | string) => createHmac("sha256", secret).update(data).digest("hex");

export function verifyHexHmac(secret: string, data: Buffer | string, signature: string | undefined): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  return safeEqual(hmacHex(secret, data), signature.toLowerCase());
}

export function bearerMatches(header: string | undefined, secret: string) {
  const token = header?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  return token !== undefined && safeEqual(token, secret);
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export const asString = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

// A payload that passed the schema but lacks what its own event type needs
// (a Sentry "issue" webhook without data.issue). Answered with 400.
export class PayloadShapeError extends Error {}
