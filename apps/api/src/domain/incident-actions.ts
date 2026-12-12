import type { Role } from "@irp/shared";
import type { Deps } from "../deps";
import { runTx } from "../lib/effects";
import { changeStatus, lockIncident, type IncidentRow } from "./incidents";
import { assertCanAct, setResponderRole } from "./responders";

// Incident commands a person issues, as one transaction each: lock the
// incident, check the person may act, change it through the state machine,
// write timeline + audit, and flush jobs/realtime after COMMIT.
//
// The HTTP routes (POST /incidents/:number/acknowledge, …) and chat buttons
// (Slack / Discord, routes/chat.ts) both call these, so a click in Slack goes
// through exactly the same authorization, state-machine validation and audit
// logging as a click in the web app. Chat code never writes to incidents.

export type ActingUser = { id: number; organizationId: number; name: string; role: Role };

// `via` ("Slack", "Discord") is recorded on the timeline entry.
export function acknowledgeIncident(deps: Pick<Deps, "pool" | "redis" | "queues">, user: ActingUser, number: number, via?: string) {
  return runTx(deps, async (db, fx) => {
    const locked = await lockIncident(db, user.organizationId, number);
    await assertCanAct(db, locked, user);
    return changeStatus(db, fx, locked, "acknowledged", { id: user.id, name: user.name }, via ? `via ${via}` : undefined);
  });
}

// "Assign to me": take command when the incident has no commander yet,
// otherwise join as a responder. Returns whether anything changed (false:
// already on it) and the role held afterwards.
export function assignIncidentToSelf(deps: Pick<Deps, "pool" | "redis" | "queues">, user: ActingUser, number: number) {
  return runTx(deps, async (db, fx) => {
    const locked: IncidentRow = await lockIncident(db, user.organizationId, number);
    const { rows } = await db.query<{ role: string }>(`SELECT role FROM incident_responders WHERE incident_id = $1 AND user_id = $2`, [
      locked.id,
      user.id,
    ]);
    const current = rows[0]?.role ?? null;
    if (current === "commander" || current === "responder") return { changed: false, role: current };
    const role = locked.commander_id === null ? "commander" : "responder";
    const changed = await setResponderRole(db, fx, locked, { id: user.id, name: user.name }, role, {
      id: user.id,
      name: user.name,
      isAdmin: user.role === "admin",
    });
    return { changed, role };
  });
}
