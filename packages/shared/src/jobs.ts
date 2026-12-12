// BullMQ queue names and job payloads, shared by the API (producer) and the
// worker (consumer). Jobs only carry ids: the worker always re-reads the
// current state from Postgres, so a delayed or retried job can't act on
// stale data.
//
//   API ── save incident (COMMIT) ──► escalations: "incident-created" { incidentId }
//                                          │  worker pages step 1, schedules step 2 (delayed job)
//                                          │  + "ack-timeout" (delayed, cancelled on acknowledge)
//                                          ▼
//                                     notifications: "deliver" { notificationId }   (email)
//                                                    "deliver-status-email" { statusEmailId } (status page subscribers)
//                                     webhooks: "deliver-webhook" { deliveryId }      (signed POST)
//                                     chat: "deliver-chat" { chatNotificationId }      (Slack / Discord)
//                                          │  5 attempts, exponential backoff
//                                          ▼  still failing
//                                     dead-letter: the job, its error and attempts — kept for
//                                     an operator to inspect, retry or discard
//
//   API ── "Generate AI draft" ──► ai-drafts: "draft-postmortem" { draftId }
//   API ── "Investigate" ─────────► investigations: "investigate" { investigationId }
//                                          worker calls the model; 3 attempts, then dead-lettered

export const QUEUES = {
  notifications: "notifications",
  escalations: "escalations",
  webhooks: "webhooks",
  deadLetter: "dead-letter",
  aiDrafts: "ai-drafts",
  investigations: "investigations",
  chat: "chat",
} as const;

// Queues whose failed jobs are dead-lettered (everything except the DLQ itself).
export const WORK_QUEUES = [QUEUES.notifications, QUEUES.escalations, QUEUES.webhooks, QUEUES.aiDrafts, QUEUES.investigations, QUEUES.chat] as const;
export type WorkQueue = (typeof WORK_QUEUES)[number];

export type DeliverNotificationJob = { notificationId: number };
export type EscalateIncidentJob = { incidentId: number };
export type DeliverWebhookJob = { deliveryId: number };
export type AiDraftJob = { draftId: number };
export type InvestigateJob = { investigationId: number };
export type DeliverChatJob = { chatNotificationId: number };
// Status page subscriber emails share the notifications queue (and its
// retry policy and dead-lettering) under their own job name.
export type DeliverStatusEmailJob = { statusEmailId: number };
export const STATUS_EMAIL_JOB = "deliver-status-email";

// A job that used up every retry. Stored as the payload of a job in the
// dead-letter queue (which no worker consumes), so the original data and
// the reason it failed survive for inspection and a manual retry.
export type DeadLetterJob = {
  queue: WorkQueue;
  name: string;
  jobId: string | null;
  data: Record<string, unknown>;
  failedReason: string;
  attemptsMade: number;
  failedAt: string; // ISO
};

// Retry policy per queue. Delays grow exponentially: 2 s, 4 s, 8 s, 16 s for
// a page — long enough to ride out a webhook/SMTP blip, short enough that a
// page is never minutes late. Escalation steps retry faster because they
// only touch Postgres. Webhooks wait longer between tries (5 s → 40 s):
// the receiver is someone else's server, which may be restarting. AI drafts
// try three times, 15 s then 30 s apart: the model API's own client already
// retries short blips (429/529), so a job-level retry is for longer outages.
export const RETRY_POLICY: Record<WorkQueue, { attempts: number; backoff: { type: "exponential"; delay: number } }> = {
  notifications: { attempts: 5, backoff: { type: "exponential", delay: 2000 } },
  escalations: { attempts: 5, backoff: { type: "exponential", delay: 1000 } },
  webhooks: { attempts: 5, backoff: { type: "exponential", delay: 5000 } },
  "ai-drafts": { attempts: 3, backoff: { type: "exponential", delay: 15_000 } },
  // Same reasoning as AI drafts: the agent's model calls retry short blips themselves.
  investigations: { attempts: 3, backoff: { type: "exponential", delay: 15_000 } },
  // Slack / Discord: 3 s → 48 s. Rate limits (429) are retried the same way;
  // revoked credentials and missing permissions are not retried at all.
  chat: { attempts: 5, backoff: { type: "exponential", delay: 3000 } },
};

// Backoff before retry number `attempt` (1-based), as BullMQ computes it.
export function backoffDelay(queue: WorkQueue, attempt: number) {
  return RETRY_POLICY[queue].backoff.delay * 2 ** (attempt - 1);
}

// BullMQ deduplicates jobs by id, so enqueuing the same notification twice
// (API after commit + worker's recovery sweep) delivers it once.
export const notificationJobId = (notificationId: number) => `notification-${notificationId}`;

// Options for every "deliver" job, wherever it is enqueued. Finished jobs
// are removed: delivery status is tracked in Postgres, and a retained
// completed job would make BullMQ silently ignore any later job with the
// same id (e.g. after ids are reused), so dedup must only apply to jobs
// that are still in flight. Failed jobs are removed too — the worker copies
// them to the dead-letter queue first.
export function deliverJobOptions(notificationId: number) {
  return {
    jobId: notificationJobId(notificationId),
    ...RETRY_POLICY.notifications,
    removeOnComplete: true,
    removeOnFail: true,
  };
}

export const webhookJobId = (deliveryId: number) => `webhook-${deliveryId}`;

// Same dedup and cleanup rules as page deliveries.
export function webhookJobOptions(deliveryId: number) {
  return {
    jobId: webhookJobId(deliveryId),
    ...RETRY_POLICY.webhooks,
    removeOnComplete: true,
    removeOnFail: true,
  };
}

export const aiDraftJobId = (draftId: number) => `ai-draft-${draftId}`;

export function aiDraftJobOptions(draftId: number) {
  return { jobId: aiDraftJobId(draftId), ...RETRY_POLICY["ai-drafts"], removeOnComplete: true, removeOnFail: true };
}

// One pending acknowledgement-timeout job per incident. The fixed id lets
// the API cancel it when someone acknowledges (queue.remove) and makes
// scheduling it twice harmless.
export const ackTimeoutJobId = (incidentId: number) => `ack-timeout-${incidentId}`;

export function ackTimeoutJobOptions(incidentId: number, delay: number) {
  return { jobId: ackTimeoutJobId(incidentId), delay, ...RETRY_POLICY.escalations, removeOnComplete: true, removeOnFail: true };
}

// Options for escalation jobs. `delay` schedules the next step.
export function escalateJobOptions(delay = 0) {
  return { delay, ...RETRY_POLICY.escalations, removeOnComplete: true, removeOnFail: true };
}

// Workers announce themselves with a short-lived key, refreshed while they
// run; `/health` and the System page count the live ones.
export const WORKER_HEARTBEAT_PREFIX = "irp:worker:";
export const WORKER_HEARTBEAT_TTL_SECONDS = 30;
export type WorkerHeartbeat = {
  id: string;
  startedAt: string;
  lastSeenAt: string;
  processed: number;
  failed: number;
  deadLettered: number;
};

export const investigationJobId = (investigationId: number) => `investigation-${investigationId}`;

export function investigationJobOptions(investigationId: number) {
  return { jobId: investigationJobId(investigationId), ...RETRY_POLICY.investigations, removeOnComplete: true, removeOnFail: true };
}

export const chatJobId = (chatNotificationId: number) => `chat-${chatNotificationId}`;

// Same dedup and cleanup rules as page and webhook deliveries.
export function chatJobOptions(chatNotificationId: number) {
  return { jobId: chatJobId(chatNotificationId), ...RETRY_POLICY.chat, removeOnComplete: true, removeOnFail: true };
}

export const statusEmailJobId = (statusEmailId: number) => `status-email-${statusEmailId}`;

// Same queue, retries and cleanup rules as page emails.
export function statusEmailJobOptions(statusEmailId: number) {
  return { jobId: statusEmailJobId(statusEmailId), ...RETRY_POLICY.notifications, removeOnComplete: true, removeOnFail: true };
}
