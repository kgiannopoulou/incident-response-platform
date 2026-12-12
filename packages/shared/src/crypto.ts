import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";

// Server-only (node:crypto): exported as "@irp/shared/crypto", not from the
// browser-safe index.

export const API_KEY_PREFIX = "ir_live_";

// 192 bits of randomness, hex-encoded: "ir_live_a8f83e7c…" (56 chars).
// The recognisable prefix lets secret scanners (GitHub, gitleaks) flag
// leaked keys and lets people tell an API key from other tokens at a glance.
export function generateApiKey() {
  return API_KEY_PREFIX + randomBytes(24).toString("hex");
}

// What we keep to identify a key in UIs and logs: enough to tell keys
// apart, far too little to use. "ir_live_a8f83e7c"
export const apiKeyDisplayPrefix = (key: string) => key.slice(0, API_KEY_PREFIX.length + 8);

// Keys are long random secrets, not human passwords, so a fast hash is the
// right tool: there is nothing to brute-force that a slow KDF (bcrypt,
// argon2) would protect, and a deterministic hash allows an indexed lookup
// (WHERE key_hash = $1) on every request. Only this hash is stored.
export function hashApiKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

// ---------------------------------------------------------------------------
// Webhook signing (Stripe-style). Each request carries
//
//   Fireline-Signature: t=1760430000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
//
// where v1 = hex(HMAC-SHA256(secret, `${t}.${body}`)). Signing the timestamp
// with the body lets receivers reject replays of an old, captured request.
// ---------------------------------------------------------------------------

export const generateWebhookSecret = () => "whsec_" + randomBytes(24).toString("hex");

export function signWebhook(secret: string, body: string, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${v1}`;
}

// What a receiver does. Constant-time comparison; rejects signatures older
// (or further in the future) than `toleranceSeconds`.
export function verifyWebhookSignature(
  secret: string,
  body: string,
  header: string | null | undefined,
  { toleranceSeconds = 300, now = Math.floor(Date.now() / 1000) } = {}
) {
  const parts = Object.fromEntries((header ?? "").split(",").map((p) => p.split("=", 2) as [string, string]));
  const timestamp = Number(parts.t);
  if (!Number.isInteger(timestamp) || !parts.v1) return false;
  if (Math.abs(now - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(signWebhook(secret, body, timestamp).split("v1=")[1], "hex");
  const actual = Buffer.from(parts.v1, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ---------------------------------------------------------------------------
// Chat integrations (Slack / Discord)
// ---------------------------------------------------------------------------

// Provider credentials at rest: AES-256-GCM with a key that lives only in the
// environment (CHAT_CREDENTIALS_KEY, 32 bytes as base64 or hex). The
// integration's public id is bound in as additional authenticated data, so a
// ciphertext copied onto another row doesn't decrypt.
//
//   "v1.<iv>.<tag>.<ciphertext>"   (base64url parts)
export function parseCredentialsKey(raw: string | undefined) {
  if (!raw) return null;
  const key = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("CHAT_CREDENTIALS_KEY must be 32 bytes, base64 or hex (openssl rand -base64 32)");
  return key;
}

export function encryptCredentials(key: Buffer, aad: string, value: unknown) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function decryptCredentials<T>(key: Buffer, aad: string, stored: string): T {
  const [version, iv, tag, ct] = stored.split(".");
  if (version !== "v1" || !iv || !tag || ct === undefined) throw new Error("Unrecognised credentials format");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  const plain = Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as T;
}

// Slack request signing: X-Slack-Signature = "v0=" + hex(HMAC-SHA256(signing
// secret, "v0:<X-Slack-Request-Timestamp>:<raw body>")). Requests older than
// five minutes are refused (replay window; the interaction id dedupes inside it).
export function verifySlackSignature(
  signingSecret: string,
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  { toleranceSeconds = 300, now = Math.floor(Date.now() / 1000) } = {}
): "ok" | "missing" | "stale" | "invalid" {
  if (!timestampHeader || !signatureHeader) return "missing";
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts)) return "invalid";
  if (Math.abs(now - ts) > toleranceSeconds) return "stale";
  const expected = Buffer.from("v0=" + createHmac("sha256", signingSecret).update(`v0:${ts}:${rawBody}`).digest("hex"));
  const actual = Buffer.from(signatureHeader);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? "ok" : "invalid";
}

export function signSlackRequest(signingSecret: string, rawBody: string, ts = Math.floor(Date.now() / 1000)) {
  return { timestamp: String(ts), signature: "v0=" + createHmac("sha256", signingSecret).update(`v0:${ts}:${rawBody}`).digest("hex") };
}

// Discord interactions: Ed25519 signature (X-Signature-Ed25519, hex) over
// X-Signature-Timestamp + raw body, with the application's public key.
// Discord itself doesn't bound the timestamp; we do (five minutes).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function verifyDiscordSignature(
  publicKeyHex: string,
  rawBody: string,
  timestampHeader: string | undefined,
  signatureHeader: string | undefined,
  { toleranceSeconds = 300, now = Math.floor(Date.now() / 1000) } = {}
): "ok" | "missing" | "stale" | "invalid" {
  if (!timestampHeader || !signatureHeader) return "missing";
  const ts = Number(timestampHeader);
  if (!Number.isInteger(ts)) return "invalid";
  if (Math.abs(now - ts) > toleranceSeconds) return "stale";
  if (!/^[0-9a-f]{128}$/i.test(signatureHeader)) return "invalid";
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]), format: "der", type: "spki" });
    return cryptoVerify(null, Buffer.from(timestampHeader + rawBody), key, Buffer.from(signatureHeader, "hex")) ? "ok" : "invalid";
  } catch {
    return "invalid";
  }
}

// Short-lived signed tokens (OAuth state, account-link links): base64url JSON
// payload + "." + HMAC. `purpose` is mixed into the key so a token minted for
// one use is refused for another.
export function signToken(secret: string, purpose: string, payload: Record<string, unknown>, ttlSeconds: number, now = Date.now()) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(now / 1000) + ttlSeconds })).toString("base64url");
  const mac = createHmac("sha256", `${purpose}:${secret}`).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyToken<T extends Record<string, unknown>>(secret: string, purpose: string, token: string, now = Date.now()): T | null {
  const [body, mac] = token.split(".");
  if (!body || !mac) return null;
  const expected = Buffer.from(createHmac("sha256", `${purpose}:${secret}`).update(body).digest("base64url"));
  const actual = Buffer.from(mac);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp: number };
    return typeof payload.exp === "number" && payload.exp * 1000 > now ? payload : null;
  } catch {
    return null;
  }
}
