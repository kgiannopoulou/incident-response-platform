import type { Pool } from "pg";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { ChatConfig } from "@irp/shared/chat-providers";
import type { IngestionStats } from "./lib/ingestion-stats";
import type { LoginThrottle, RateLimiter } from "./lib/rate-limit";
import type { RealtimeHub } from "./lib/realtime";

// Everything the app needs from the outside world, passed in explicitly so
// the integration tests can build the app against a test database.
export type Deps = {
  pool: Pool;
  redis: Redis; // publisher connection
  queues: { notifications: Queue; escalations: Queue; webhooks: Queue; deadLetter: Queue; aiDrafts: Queue; investigations: Queue; chat: Queue };
  hub: RealtimeHub;
  rateLimiter: RateLimiter;
  loginThrottle: LoginThrottle;
  // Requests per minute per credential (or IP) across the whole API; default 1200.
  floodGuardPerMinute?: number;
  jwtSecret: string;
  webOrigin: string;
  secureCookies: boolean;
  // Express "trust proxy" setting, so req.ip (used for auth-failure rate
  // limiting) is the real client behind a load balancer. Off by default.
  trustProxy?: boolean | number | string;
  // Latency / throughput of POST /alerts in this process; createApp makes one
  // when not given (tests pass their own to inspect it).
  ingestionStats?: IngestionStats;
  // "Simulate production incident" (routes/demo.ts). timeScale = ms per
  // scenario second; tests set 0 to play every step at once.
  demo?: { enabled: boolean; timeScale?: number };
  // Slack / Discord apps (chatConfigFromEnv). Absent or unconfigured: the
  // settings page shows how to configure them and the endpoints answer 404.
  chat?: ChatConfig;
  // Subscribe requests per client IP per 15 minutes on public status pages; default 10.
  statusSubscribeLimit?: number;
};
