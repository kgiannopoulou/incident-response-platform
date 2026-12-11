# On-call scheduling

Escalation policies say *when* to page. On-call schedules say *who* on a team that is right now.
An escalation step can target a schedule, and the worker turns that into a person **at the moment
the step is paged** — so a page that goes out after a handover, or after someone called in sick,
reaches whoever is on call then, not whoever was on call when the incident opened.

```
Escalation policy "Platform on-call"
  0 min  → On call: Platform primary ──► resolved when the step runs ──► Jordan (today) / Alex (tomorrow)
  3 min  → Alex Morgan
```

## Model

```
on_call_schedules 1──n on_call_rotations 1──n on_call_participants
                  1──n on_call_overrides
escalation_step_targets.schedule_id ──► on_call_schedules   (target_type = 'on_call_schedule')
```

| | |
| --- | --- |
| **Schedule** | Belongs to a team, has an IANA time zone (`Europe/Athens`). Calendar maths happens in that zone. |
| **Rotation** | Members in hand-over order, a start date, a handover time (local), a shift length of N days or weeks, an optional end date. A schedule can have up to 5 rotations ("layers"). |
| **Override** | Puts one person on call for a fixed window (`startsAt`/`endsAt`, UTC) with a reason: holiday, sickness, vacation, other. |

Nothing stores "who is on call". It is calculated from these rows whenever it's needed, by one pure
function in [packages/shared/src/oncall.ts](../packages/shared/src/oncall.ts), used by the API
(dashboard, calendar), the worker (paging) and the browser.

## Who is on call at instant *t*

1. **Overrides** covering *t* win. When several overlap, the most recently created one wins.
2. Otherwise the **last rotation** (highest layer) that is running at *t* and has members:
   - shift *k* starts at `startDate + k × length` days, at `handoverTime`, in the schedule's zone;
   - the person on call is `participants[k mod n]`.
3. Otherwise **nobody**: the schedule has a gap.

Timestamps are stored in UTC (`TIMESTAMPTZ`); dates and handover times are local (`DATE`, `TIME`).
That keeps a 09:00 handover at 09:00 local time all year:

| Case | Behaviour |
| --- | --- |
| Daylight saving starts | The shift that spans it is 23 h; the next handover is still 09:00 local (06:00Z instead of 07:00Z in Athens) |
| Daylight saving ends | That shift is 25 h |
| Handover time skipped by spring-forward (03:30 when clocks jump 03:00 → 04:00) | Happens when the clock jumps past it (04:30) |
| Handover time repeated by fall-back | The first occurrence |
| Zone ahead of / behind UTC | The *local* date counts: a Tokyo midnight handover is at 15:00Z the day before |
| Before the start date, after the end date, empty rotation | Lower layers, then nobody |

## Paging

`escalationStepRecipients()` resolves a step's users, team members and schedules, once each, at
execution time. The timeline says who was paged and why:

```
Paged Jordan Lee (on call for Platform primary) (escalation level 1)
Paged nobody on call for Payments primary (escalation level 1)
```

and its metadata records each schedule's answer
(`onCall: [{ scheduleId, scheduleName, userId, userName }]`). A schedule with nobody on call pages no
one; escalation still advances, so the next step is paged on time. The same resolution runs for the
automatic escalation job, the sweeper's catch-up of overdue jobs, the acknowledgement timeout and the
**Escalate** button.

A schedule that a policy still pages can't be deleted (`409`, and `ON DELETE RESTRICT` on the
foreign key), so a step never silently loses its target.

## API

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/on-call/schedules` | Every schedule with rotations, current and upcoming overrides, the policies paging it, `current` (who is on call now and since when) and `upcoming` shifts |
| GET | `/on-call/schedules/:id` | One schedule |
| GET | `/on-call/schedules/:id/on-call?at=` | Who is on call at an ISO timestamp (default: now): `user`, `source` (`rotation` / `override` / `gap`), `start`, `end` |
| GET | `/on-call/schedules/:id/timeline?from=&to=` | Final shifts over a window of up to 62 days, overrides applied — what the calendar draws |
| POST | `/on-call/schedules` | Admin. `{ name, description?, teamId, timeZone, rotations: [{ name?, startDate, endDate?, handoverTime?, lengthUnit?, lengthCount?, participants: [userId…] }] }` |
| PUT | `/on-call/schedules/:id` | Admin. Replaces settings and **all** rotations in one transaction |
| DELETE | `/on-call/schedules/:id` | Admin. `409` while an escalation policy pages it |
| POST | `/on-call/schedules/:id/overrides` | Admin. `{ userId, startsAt, endsAt, reason?, note? }` — up to 90 days |
| DELETE | `/on-call/schedules/:id/overrides/:overrideId` | Admin |

Defaults: `handoverTime` `09:00`, `lengthUnit` `week`, `lengthCount` 1. Members and override users
must belong to your organization; every change is in the audit log.

```json
{
  "name": "Payments primary",
  "teamId": 1,
  "timeZone": "Europe/Athens",
  "rotations": [
    { "name": "Primary", "startDate": "2026-12-07", "handoverTime": "09:00", "lengthUnit": "week", "participants": [2, 3] }
  ]
}
```

In an escalation policy: `{ "targetType": "on_call_schedule", "targetId": 1 }`.

## Dashboard

`/on-call` shows, per schedule, who is on call now, since when and who takes over next; a four-week
calendar in the schedule's time zone (overrides orange, gaps red); upcoming shifts; rotations;
overrides; and, for admins, the schedule editor (team, members in order, start date, length,
time zone, handover time, extra layers) and the override form.

![On-call dashboard](screenshots/on-call.jpg)

## Tests

- `packages/shared/test/oncall.test.ts` — time-zone conversion, handover exactness, zones ahead of and
  behind UTC, DST start/end (23 h / 25 h shifts, skipped and repeated handover times), layers, empty
  rotations, overlapping overrides, the calendar timeline, validation.
- `apps/worker/test/on-call.test.ts` — paging resolves at execution time: a delayed job after a
  handover pages the new responder; an override added after the incident opened is used; gaps and
  empty rotations page no one and escalation moves on; the acknowledgement timeout resolves too.
- `apps/api/test/on-call.test.ts` — CRUD and validation, admin-only writes, tenancy, `on-call?at=`,
  the timeline, overrides, policy targets, delete protection, and an alert → incident → *Escalate*
  paging the person covering via an override.
