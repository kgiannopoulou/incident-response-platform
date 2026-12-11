import type pg from "pg";
import { resolveOnCall } from "./oncall";
import { escalationDueAt, nextEscalationStep, type EscalationStepTiming } from "@irp/shared";

// Escalation data access shared by the API (manual "Escalate") and the
// worker (automatic escalation, acknowledgement timeouts), so both page a
// step in exactly the same way. Callers run these inside a transaction that
// already holds the incident's row lock.

type Db = pg.Pool | pg.PoolClient;

export async function loadEscalationSteps(db: Db, policyId: number): Promise<EscalationStepTiming[]> {
  const { rows } = await db.query<EscalationStepTiming>(
    `SELECT position, delay_minutes AS "delayMinutes" FROM escalation_steps WHERE policy_id = $1 ORDER BY position`,
    [policyId]
  );
  return rows;
}

export type Recipient = { id: number; name: string };

// Who an on-call schedule target resolved to when its step was paged.
export type OnCallResolution = { scheduleId: number; scheduleName: string; userId: number | null; userName: string | null };

// Everyone a step pages, once each: its users, the members of its teams,
// and whoever is on call for its schedules at `at`. Schedules are resolved
// here, when the step runs — not when the incident opened — so a page sent
// after a handover (or a newly added override) reaches the person on call
// now.
export async function escalationStepRecipients(
  db: Db,
  policyId: number,
  position: number,
  at: Date = new Date()
): Promise<{ recipients: Recipient[]; onCall: OnCallResolution[] }> {
  const { rows } = await db.query<Recipient>(
    `SELECT DISTINCT u.id, u.name
     FROM escalation_steps s
     JOIN escalation_step_targets t ON t.step_id = s.id
     LEFT JOIN team_members tm ON tm.team_id = t.team_id
     JOIN users u ON u.id = COALESCE(t.user_id, tm.user_id)
     WHERE s.policy_id = $1 AND s.position = $2`,
    [policyId, position]
  );
  const { rows: schedules } = await db.query<{ schedule_id: number }>(
    `SELECT t.schedule_id FROM escalation_steps s JOIN escalation_step_targets t ON t.step_id = s.id
     WHERE s.policy_id = $1 AND s.position = $2 AND t.schedule_id IS NOT NULL ORDER BY t.id`,
    [policyId, position]
  );
  const onCall: OnCallResolution[] = [];
  const byId = new Map(rows.map((u) => [u.id, u]));
  for (const answer of await resolveOnCall(db, schedules.map((s) => s.schedule_id), at)) {
    onCall.push({
      scheduleId: answer.scheduleId,
      scheduleName: answer.scheduleName,
      userId: answer.responder?.id ?? null,
      userName: answer.responder?.name ?? null,
    });
    if (answer.responder) byId.set(answer.responder.id, answer.responder);
  }
  const recipients = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id);
  return { recipients, onCall };
}

// When the first step of a policy is due for an incident triggered now
// (null = no policy / no steps: nothing to page).
export async function firstEscalationAt(db: Db, policyId: number | null, triggeredAt: Date) {
  if (!policyId) return null;
  const first = nextEscalationStep(await loadEscalationSteps(db, policyId), 0);
  return first ? escalationDueAt(triggeredAt, first, triggeredAt) : null;
}

export type PagedStep = {
  level: number;
  recipients: Recipient[];
  onCall: OnCallResolution[]; // schedule targets of the step and who they resolved to
  notificationIds: number[]; // rows created now; deliver them after COMMIT
  nextEscalationAt: Date | null;
};

// Pages the step after the incident's current escalation_level: one
// notification row per recipient (the unique index makes a retried step
// page nobody twice), then advances escalation_level and schedules the
// following step — only while the incident is still unacknowledged.
// Returns null when the policy has no further step. Pages are "triggered"
// for the first automatic step and "escalated" after that (and whenever a
// person escalates by hand).
export async function pageNextEscalationStep(
  db: pg.PoolClient,
  incident: { id: number; status: string; escalation_level: number; triggered_at: Date },
  policyId: number,
  { manual = false, at = new Date() }: { manual?: boolean; at?: Date } = {}
): Promise<PagedStep | null> {
  const steps = await loadEscalationSteps(db, policyId);
  const step = nextEscalationStep(steps, incident.escalation_level);
  if (!step) return null;

  const { recipients, onCall } = await escalationStepRecipients(db, policyId, step.position, at);
  const kind = incident.escalation_level === 0 && !manual ? "triggered" : "escalated";
  const notificationIds: number[] = [];
  for (const user of recipients) {
    const { rows } = await db.query<{ id: number }>(
      `INSERT INTO notifications (incident_id, user_id, kind, escalation_level) VALUES ($1, $2, $3, $4)
       ON CONFLICT (incident_id, user_id, kind, escalation_level) DO NOTHING RETURNING id`,
      [incident.id, user.id, kind, step.position]
    );
    if (rows[0]) notificationIds.push(rows[0].id);
  }

  const following = nextEscalationStep(steps, step.position);
  const nextEscalationAt =
    incident.status === "triggered" && following ? escalationDueAt(incident.triggered_at, following) : null;
  await db.query(`UPDATE incidents SET escalation_level = $2, next_escalation_at = $3 WHERE id = $1`, [
    incident.id,
    step.position,
    nextEscalationAt,
  ]);
  return { level: step.position, recipients, onCall, notificationIds, nextEscalationAt };
}

// "Sam, Alex (on call for Payments primary)" — who a paged step reached, for
// the incident timeline. A schedule with nobody on call is called out, since
// that page reached no one.
export function describePagedRecipients(paged: Pick<PagedStep, "recipients" | "onCall">) {
  const onCallFor = new Map<number, string[]>();
  for (const o of paged.onCall) if (o.userId) onCallFor.set(o.userId, [...(onCallFor.get(o.userId) ?? []), o.scheduleName]);
  const names = paged.recipients.map((r) => (onCallFor.has(r.id) ? `${r.name} (on call for ${onCallFor.get(r.id)!.join(", ")})` : r.name));
  const gaps = paged.onCall.filter((o) => !o.userId).map((o) => `nobody on call for ${o.scheduleName}`);
  return [...names, ...gaps].join(", ") || "nobody (empty step)";
}

// Timeline metadata for a paged step.
export const pagedMetadata = (paged: Pick<PagedStep, "level" | "recipients" | "onCall">) => ({
  level: paged.level,
  userIds: paged.recipients.map((r) => r.id),
  ...(paged.onCall.length ? { onCall: paged.onCall } : {}),
});
