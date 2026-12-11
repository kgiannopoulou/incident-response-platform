import { z } from "zod";

// On-call scheduling: who is the person on call for a team right now.
//
//   Schedule "Payments primary" (Europe/Athens)
//     Rotation: Sam → Alex → Jordan, weekly, handover Monday 09:00, from 2026-12-07
//     Override: Jordan covers 24–26 Dec (holiday)
//
// Timestamps are stored and compared in UTC. Calendar arithmetic (the start
// date, the handover time, "one week later") happens in the schedule's own
// time zone, so a 09:00 handover stays at 09:00 local time across daylight-
// saving changes — the shift that spans a DST change is an hour shorter or
// longer, never shifted to 08:00 or 10:00.
//
// Precedence, highest first:
//   1. Overrides. When overrides overlap, the most recently created one wins.
//   2. Rotations ("layers"). When several are active at once, the one listed
//      last wins; a rotation is active from its start date's handover to its
//      end date's handover (open-ended when it has no end date).
//   3. Nobody — the schedule has a gap; a page to it reaches no one.
//
// Pure code, browser-safe (Intl only): used by the API (current responder,
// calendar), the worker (paging at execution time) and the web dashboard.

export const ROTATION_LENGTH_UNITS = ["day", "week"] as const;
export type RotationLengthUnit = (typeof ROTATION_LENGTH_UNITS)[number];

export const OVERRIDE_REASONS = ["holiday", "sickness", "vacation", "other"] as const;
export type OverrideReason = (typeof OVERRIDE_REASONS)[number];

export const MAX_ROTATIONS = 5;
export const MAX_PARTICIPANTS = 50;
export const MAX_OVERRIDE_DAYS = 90;
export const MAX_TIMELINE_DAYS = 62;

const DAY_MS = 86_400_000;

// ---------------------------------------------------------------------------
// Time zones
// ---------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(timeZone: string) {
  if (!timeZone || timeZone.length > 64) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

export type LocalParts = { year: number; month: number; day: number; hour: number; minute: number; second: number };

// Wall-clock reading of an instant in a time zone.
export function localParts(at: Date, timeZone: string): LocalParts {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(at)) {
    if (p.type !== "literal") parts[p.type] = Number(p.value);
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour % 24, minute: parts.minute, second: parts.second };
}

// Offset of the zone from UTC at an instant, in milliseconds (+2 h → 7_200_000).
function offsetAt(utcMs: number, timeZone: string) {
  const p = localParts(new Date(utcMs), timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

function parseLocalDate(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  return { y, m, d };
}

function parseTime(time: string) {
  const [h, min] = time.split(":").map(Number);
  return { h, min };
}

// The instant at which the wall clock in `timeZone` reads `date` `time`.
// Daylight-saving edge cases resolve the way calendars do ("compatible"):
//   - a time skipped by spring-forward (03:30 when clocks jump 03:00 → 04:00)
//     moves forward by the gap, to 04:30;
//   - a time repeated by fall-back (03:30 happening twice) is the first one.
export function zonedTimeToUtc(date: string, time: string, timeZone: string): Date {
  const { y, m, d } = parseLocalDate(date);
  const { h, min } = parseTime(time);
  const wall = Date.UTC(y, m - 1, d, h, min);
  const before = offsetAt(wall - DAY_MS, timeZone);
  const after = offsetAt(wall + DAY_MS, timeZone);
  const candidates = [wall - before, wall - after].filter((utc) => utc + offsetAt(utc, timeZone) === wall);
  if (candidates.length) return new Date(Math.min(...candidates));
  return new Date(wall - before); // in a gap: shift forward by the gap's length
}

// "YYYY-MM-DD" calendar date of an instant in a time zone.
export function localDateOf(at: Date, timeZone: string) {
  const p = localParts(at, timeZone);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

export function addDays(date: string, days: number) {
  const { y, m, d } = parseLocalDate(date);
  const t = new Date(Date.UTC(y, m - 1, d) + days * DAY_MS);
  return `${pad(t.getUTCFullYear(), 4)}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

// Whole calendar days from a to b (b − a).
export function daysBetween(a: string, b: string) {
  const pa = parseLocalDate(a);
  const pb = parseLocalDate(b);
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / DAY_MS);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const isRealDate = (s: string) => {
  const { y, m, d } = parseLocalDate(s);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

export const localDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "expected a date like 2026-12-07")
  .refine(isRealDate, "not a calendar date");
export const timeOfDaySchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "expected a 24-hour time like 09:00");
export const timeZoneSchema = z.string().refine(isValidTimeZone, "unknown time zone (use an IANA name such as Europe/Athens)");

export const rotationSchema = z
  .object({
    name: z.string().trim().min(1).max(100).default("Rotation"),
    startDate: localDateSchema,
    endDate: localDateSchema.nullable().default(null),
    handoverTime: timeOfDaySchema.default("09:00"),
    lengthUnit: z.enum(ROTATION_LENGTH_UNITS).default("week"),
    lengthCount: z.number().int().min(1).max(52).default(1),
    // User ids in hand-over order; the first one is on call from startDate.
    participants: z.array(z.number().int().positive()).min(1, "a rotation needs at least one member").max(MAX_PARTICIPANTS),
  })
  .superRefine((r, ctx) => {
    if (Array.isArray(r.participants) && new Set(r.participants).size !== r.participants.length) {
      ctx.addIssue({ code: "custom", path: ["participants"], message: "a person can appear only once in a rotation" });
    }
    if (typeof r.endDate === "string" && typeof r.startDate === "string" && r.endDate <= r.startDate) {
      ctx.addIssue({ code: "custom", path: ["endDate"], message: "the end date must come after the start date" });
    }
  });
export type RotationInput = z.infer<typeof rotationSchema>;

export const onCallScheduleSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).default(""),
  teamId: z.number().int().positive(),
  timeZone: timeZoneSchema,
  rotations: z.array(rotationSchema).min(1, "a schedule needs at least one rotation").max(MAX_ROTATIONS),
});
export type OnCallScheduleInput = z.infer<typeof onCallScheduleSchema>;

export const onCallOverrideSchema = z
  .object({
    userId: z.number().int().positive(),
    startsAt: z.iso.datetime({ offset: true }).transform((s) => new Date(s)),
    endsAt: z.iso.datetime({ offset: true }).transform((s) => new Date(s)),
    reason: z.enum(OVERRIDE_REASONS).default("other"),
    note: z.string().trim().max(500).default(""),
  })
  .superRefine((o, ctx) => {
    if (!(o.startsAt instanceof Date) || !(o.endsAt instanceof Date)) return; // already reported
    if (o.endsAt <= o.startsAt) {
      ctx.addIssue({ code: "custom", path: ["endsAt"], message: "the override must end after it starts" });
    } else if (o.endsAt.getTime() - o.startsAt.getTime() > MAX_OVERRIDE_DAYS * DAY_MS) {
      ctx.addIssue({ code: "custom", path: ["endsAt"], message: `an override can last at most ${MAX_OVERRIDE_DAYS} days` });
    }
  });
export type OnCallOverrideInput = z.infer<typeof onCallOverrideSchema>;

// ---------------------------------------------------------------------------
// Rotation calculation
// ---------------------------------------------------------------------------

export type RotationSpec = {
  id?: number;
  startDate: string;
  endDate: string | null;
  handoverTime: string;
  lengthUnit: RotationLengthUnit;
  lengthCount: number;
  participants: readonly number[];
};

export type OverrideSpec = { id: number; userId: number; startsAt: Date; endsAt: Date };

export type ScheduleSpec = {
  timeZone: string;
  rotations: readonly RotationSpec[]; // layer order: later entries win
  overrides: readonly OverrideSpec[];
};

export const shiftLengthDays = (r: Pick<RotationSpec, "lengthUnit" | "lengthCount">) =>
  r.lengthCount * (r.lengthUnit === "week" ? 7 : 1);

// When shift number `index` (0 = the first) of a rotation begins.
export function handoverAt(r: RotationSpec, timeZone: string, index: number) {
  return zonedTimeToUtc(addDays(r.startDate, index * shiftLengthDays(r)), r.handoverTime, timeZone);
}

export const rotationStartsAt = (r: RotationSpec, timeZone: string) => zonedTimeToUtc(r.startDate, r.handoverTime, timeZone);
export const rotationEndsAt = (r: RotationSpec, timeZone: string) =>
  r.endDate ? zonedTimeToUtc(r.endDate, r.handoverTime, timeZone) : null;

// Number of the shift running at `at` — may be negative (before the start)
// and ignores the end date and the participant list.
function shiftIndexAt(r: RotationSpec, timeZone: string, at: Date) {
  const length = shiftLengthDays(r);
  let index = Math.floor(daysBetween(r.startDate, localDateOf(at, timeZone)) / length);
  while (handoverAt(r, timeZone, index) > at) index--;
  while (handoverAt(r, timeZone, index + 1) <= at) index++;
  return index;
}

export type RotationShift = { index: number; userId: number; start: Date; end: Date };

// The rotation's shift at `at`, or null when the rotation is not running
// then (not started, ended) or has nobody in it.
export function rotationShiftAt(r: RotationSpec, timeZone: string, at: Date): RotationShift | null {
  if (r.participants.length === 0) return null;
  const end = rotationEndsAt(r, timeZone);
  if (at < rotationStartsAt(r, timeZone) || (end && at >= end)) return null;
  const index = shiftIndexAt(r, timeZone, at);
  let shiftEnd = handoverAt(r, timeZone, index + 1);
  if (end && end < shiftEnd) shiftEnd = end;
  return { index, userId: r.participants[index % r.participants.length], start: handoverAt(r, timeZone, index), end: shiftEnd };
}

export type OnCallNow = {
  userId: number;
  source: "override" | "rotation";
  rotationIndex: number | null; // position of the rotation in schedule.rotations
  overrideId: number | null;
  start: Date; // when this responder's shift (or override) began
  end: Date; // when it ends, unless a higher-precedence entry interrupts it
};

// Overlapping overrides: the most recently created one wins (highest id).
export function activeOverride(overrides: readonly OverrideSpec[], at: Date) {
  let winner: OverrideSpec | null = null;
  for (const o of overrides) {
    if (o.startsAt <= at && at < o.endsAt && (!winner || o.id > winner.id)) winner = o;
  }
  return winner;
}

// Who is on call for the schedule at `at` (null = nobody: a gap).
export function onCallAt(schedule: ScheduleSpec, at: Date): OnCallNow | null {
  const override = activeOverride(schedule.overrides, at);
  if (override) {
    return { userId: override.userId, source: "override", rotationIndex: null, overrideId: override.id, start: override.startsAt, end: override.endsAt };
  }
  for (let i = schedule.rotations.length - 1; i >= 0; i--) {
    const shift = rotationShiftAt(schedule.rotations[i], schedule.timeZone, at);
    if (shift) return { userId: shift.userId, source: "rotation", rotationIndex: i, overrideId: null, start: shift.start, end: shift.end };
  }
  return null;
}

export type OnCallSegment = {
  start: Date;
  end: Date;
  userId: number | null; // null = nobody on call
  source: "override" | "rotation" | "gap";
  rotationIndex: number | null;
  overrideId: number | null;
};

// The schedule's final on-call timeline over [from, to): consecutive
// segments, each with one responder (or a gap), overrides already applied.
// This is what the calendar draws and what "upcoming shifts" lists.
export function onCallTimeline(schedule: ScheduleSpec, from: Date, to: Date): OnCallSegment[] {
  if (to <= from) return [];
  const { timeZone } = schedule;
  const boundaries = new Set<number>([from.getTime(), to.getTime()]);
  const add = (d: Date | null) => {
    if (d && d > from && d < to) boundaries.add(d.getTime());
  };
  for (const o of schedule.overrides) {
    add(o.startsAt);
    add(o.endsAt);
  }
  for (const r of schedule.rotations) {
    add(rotationStartsAt(r, timeZone));
    add(rotationEndsAt(r, timeZone));
    let index = Math.max(0, shiftIndexAt(r, timeZone, from));
    for (let guard = 0; guard < 5000; guard++, index++) {
      const at = handoverAt(r, timeZone, index);
      if (at >= to) break;
      add(at);
    }
  }

  const points = [...boundaries].sort((a, b) => a - b);
  const segments: OnCallSegment[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const start = new Date(points[i]);
    const end = new Date(points[i + 1]);
    const now = onCallAt(schedule, start);
    const segment: OnCallSegment = now
      ? { start, end, userId: now.userId, source: now.source, rotationIndex: now.rotationIndex, overrideId: now.overrideId }
      : { start, end, userId: null, source: "gap", rotationIndex: null, overrideId: null };
    const last = segments[segments.length - 1];
    if (
      last &&
      last.userId === segment.userId &&
      last.source === segment.source &&
      last.rotationIndex === segment.rotationIndex &&
      last.overrideId === segment.overrideId &&
      // Two consecutive rotation shifts of the same person (a one-person
      // rotation) stay one segment; a handover to someone else never merges.
      last.end.getTime() === segment.start.getTime()
    ) {
      last.end = end;
    } else {
      segments.push(segment);
    }
  }
  return segments;
}

// "Daily", "Weekly", "Every 2 weeks", "Every 3 days".
export function describeRotationLength(r: Pick<RotationSpec, "lengthUnit" | "lengthCount">) {
  if (r.lengthCount === 1) return r.lengthUnit === "week" ? "Weekly" : "Daily";
  return `Every ${r.lengthCount} ${r.lengthUnit}s`;
}
