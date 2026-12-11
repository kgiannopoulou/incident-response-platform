import { describe, expect, it } from "vitest";
import {
  addDays,
  daysBetween,
  describeRotationLength,
  isValidTimeZone,
  localDateOf,
  onCallAt,
  onCallOverrideSchema,
  onCallScheduleSchema,
  onCallTimeline,
  rotationShiftAt,
  zonedTimeToUtc,
  type OverrideSpec,
  type RotationSpec,
  type ScheduleSpec,
} from "../src/oncall";

const t = (iso: string) => new Date(iso);
const rotation = (overrides: Partial<RotationSpec> = {}): RotationSpec => ({
  startDate: "2026-12-07",
  endDate: null,
  handoverTime: "09:00",
  lengthUnit: "week",
  lengthCount: 1,
  participants: [1, 2, 3],
  ...overrides,
});
const schedule = (timeZone: string, rotations: RotationSpec[], overrides: OverrideSpec[] = []): ScheduleSpec => ({ timeZone, rotations, overrides });
const who = (s: ScheduleSpec, iso: string) => onCallAt(s, t(iso))?.userId ?? null;

describe("time-zone helpers", () => {
  it("validates IANA names", () => {
    expect(isValidTimeZone("Europe/Athens")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });

  it("converts local wall-clock time to UTC with the offset of that day", () => {
    expect(zonedTimeToUtc("2026-01-15", "09:00", "Europe/Athens").toISOString()).toBe("2026-01-15T07:00:00.000Z"); // EET +2
    expect(zonedTimeToUtc("2026-07-15", "09:00", "Europe/Athens").toISOString()).toBe("2026-07-15T06:00:00.000Z"); // EEST +3
    expect(zonedTimeToUtc("2026-07-15", "09:00", "America/Los_Angeles").toISOString()).toBe("2026-07-15T16:00:00.000Z");
    expect(zonedTimeToUtc("2026-07-15", "09:00", "UTC").toISOString()).toBe("2026-07-15T09:00:00.000Z");
  });

  it("moves a time skipped by spring-forward later by the gap", () => {
    // Athens, 29 Mar 2026: 03:00 → 04:00. 03:30 doesn't exist; it becomes 04:30 EEST.
    expect(zonedTimeToUtc("2026-03-29", "03:30", "Europe/Athens").toISOString()).toBe("2026-03-29T01:30:00.000Z");
    // New York, 8 Mar 2026: 02:00 → 03:00.
    expect(zonedTimeToUtc("2026-03-08", "02:30", "America/New_York").toISOString()).toBe("2026-03-08T07:30:00.000Z");
  });

  it("picks the first of two times repeated by fall-back", () => {
    // Athens, 25 Oct 2026: 04:00 → 03:00, so 03:30 happens at 00:30Z and 01:30Z.
    expect(zonedTimeToUtc("2026-10-25", "03:30", "Europe/Athens").toISOString()).toBe("2026-10-25T00:30:00.000Z");
    expect(zonedTimeToUtc("2026-11-01", "01:30", "America/New_York").toISOString()).toBe("2026-11-01T05:30:00.000Z");
  });

  it("reads calendar dates in the schedule's zone, not UTC's", () => {
    expect(localDateOf(t("2026-12-10T15:00:00Z"), "Asia/Tokyo")).toBe("2026-12-11");
    expect(localDateOf(t("2026-12-10T03:00:00Z"), "America/Los_Angeles")).toBe("2026-12-09");
    expect(addDays("2026-02-27", 2)).toBe("2026-03-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2); // across DST: still 2 calendar days
  });
});

describe("rotation calculation", () => {
  const weekly = schedule("Europe/Athens", [rotation()]); // Mondays 09:00 Athens from 7 Dec 2026

  it("hands over at the configured local time, in member order, wrapping around", () => {
    expect(who(weekly, "2026-12-07T07:00:00Z")).toBe(1); // 09:00 Athens on the start date
    expect(who(weekly, "2026-12-10T12:00:00Z")).toBe(1);
    expect(who(weekly, "2026-12-14T07:00:00Z")).toBe(2);
    expect(who(weekly, "2026-12-21T07:00:00Z")).toBe(3);
    expect(who(weekly, "2026-12-28T07:00:00Z")).toBe(1);
    expect(who(weekly, "2027-06-01T12:00:00Z")).not.toBeNull();
  });

  it("is exact at the handover instant", () => {
    expect(who(weekly, "2026-12-14T06:59:59.999Z")).toBe(1);
    expect(who(weekly, "2026-12-14T07:00:00.000Z")).toBe(2);
  });

  it("reports the shift's start and end", () => {
    const now = onCallAt(weekly, t("2026-12-15T12:00:00Z"))!;
    expect(now).toMatchObject({ userId: 2, source: "rotation", rotationIndex: 0, overrideId: null });
    expect(now.start.toISOString()).toBe("2026-12-14T07:00:00.000Z");
    expect(now.end.toISOString()).toBe("2026-12-21T07:00:00.000Z");
  });

  it("has nobody on call before the rotation starts or after it ends", () => {
    expect(who(weekly, "2026-12-07T06:59:59Z")).toBeNull();
    const ended = schedule("Europe/Athens", [rotation({ endDate: "2026-12-21" })]);
    expect(who(ended, "2026-12-21T06:59:59Z")).toBe(2);
    expect(who(ended, "2026-12-21T07:00:00Z")).toBeNull();
    expect(onCallAt(ended, t("2026-12-15T00:00:00Z"))!.end.toISOString()).toBe("2026-12-21T07:00:00.000Z");
  });

  it("supports daily and multi-week lengths", () => {
    const daily = schedule("UTC", [rotation({ lengthUnit: "day", participants: [1, 2] })]);
    expect(who(daily, "2026-12-07T09:00:00Z")).toBe(1);
    expect(who(daily, "2026-12-08T08:59:00Z")).toBe(1);
    expect(who(daily, "2026-12-08T09:00:00Z")).toBe(2);
    expect(who(daily, "2026-12-09T09:00:00Z")).toBe(1);
    const fortnightly = schedule("UTC", [rotation({ lengthCount: 2, participants: [1, 2] })]);
    expect(who(fortnightly, "2026-12-20T12:00:00Z")).toBe(1);
    expect(who(fortnightly, "2026-12-21T09:00:00Z")).toBe(2);
    expect(describeRotationLength({ lengthUnit: "week", lengthCount: 1 })).toBe("Weekly");
    expect(describeRotationLength({ lengthUnit: "day", lengthCount: 1 })).toBe("Daily");
    expect(describeRotationLength({ lengthUnit: "week", lengthCount: 2 })).toBe("Every 2 weeks");
  });

  it("an empty rotation has nobody on call", () => {
    expect(who(schedule("UTC", [rotation({ participants: [] })]), "2026-12-10T12:00:00Z")).toBeNull();
    expect(rotationShiftAt(rotation({ participants: [] }), "UTC", t("2026-12-10T12:00:00Z"))).toBeNull();
  });

  it("a later rotation layer wins while it runs; an empty one falls through", () => {
    const base = rotation({ participants: [1, 2, 3] });
    const replacement = rotation({ startDate: "2026-12-21", participants: [7, 8] });
    const s = schedule("UTC", [base, replacement]);
    expect(who(s, "2026-12-15T12:00:00Z")).toBe(2);
    expect(who(s, "2026-12-21T09:00:00Z")).toBe(7);
    expect(onCallAt(s, t("2026-12-21T09:00:00Z"))!.rotationIndex).toBe(1);
    const withEmptyTop = schedule("UTC", [base, rotation({ participants: [] })]);
    expect(who(withEmptyTop, "2026-12-15T12:00:00Z")).toBe(2);
  });
});

describe("timezone boundaries", () => {
  it("uses the local date: a Tokyo midnight handover happens at 15:00 UTC the day before", () => {
    const tokyo = schedule("Asia/Tokyo", [rotation({ startDate: "2026-12-01", handoverTime: "00:00", lengthUnit: "day", participants: [1, 2] })]);
    // Both instants fall on 10 Dec in UTC, but on different days in Tokyo.
    expect(who(tokyo, "2026-12-10T14:59:59Z")).toBe(2); // 10 Dec 23:59:59 JST, shift 9
    expect(who(tokyo, "2026-12-10T15:00:00Z")).toBe(1); // 11 Dec 00:00 JST, shift 10
  });

  it("works for zones behind UTC, where the local date lags", () => {
    const la = schedule("America/Los_Angeles", [rotation({ startDate: "2026-12-07", handoverTime: "18:00", lengthUnit: "day", participants: [1, 2] })]);
    // 18:00 PST = 02:00Z the next UTC day.
    expect(who(la, "2026-12-08T01:59:00Z")).toBeNull();
    expect(who(la, "2026-12-08T02:00:00Z")).toBe(1);
    expect(who(la, "2026-12-09T02:00:00Z")).toBe(2);
  });

  it("gives the same answer for the same instant written with any offset", () => {
    const s = schedule("Europe/Athens", [rotation()]);
    expect(who(s, "2026-12-14T09:00:00+02:00")).toBe(who(s, "2026-12-14T07:00:00Z"));
    expect(who(s, "2026-12-14T02:00:00-05:00")).toBe(2);
  });
});

describe("daylight-saving changes", () => {
  it("keeps a daily 09:00 handover at 09:00 local across spring-forward (a 23 h shift)", () => {
    const s = schedule("Europe/Athens", [rotation({ startDate: "2026-03-27", lengthUnit: "day" })]);
    // 27 & 28 Mar: 09:00 EET = 07:00Z. 29 Mar onwards: 09:00 EEST = 06:00Z.
    expect(who(s, "2026-03-28T07:00:00Z")).toBe(2);
    expect(who(s, "2026-03-29T05:59:59Z")).toBe(2);
    expect(who(s, "2026-03-29T06:00:00Z")).toBe(3); // a naive UTC calculation would say 07:00Z
    const shift = onCallAt(s, t("2026-03-28T12:00:00Z"))!;
    expect((shift.end.getTime() - shift.start.getTime()) / 3_600_000).toBe(23);
  });

  it("keeps it at 09:00 local across fall-back (a 25 h shift)", () => {
    const s = schedule("Europe/Athens", [rotation({ startDate: "2026-10-24", lengthUnit: "day" })]);
    expect(who(s, "2026-10-24T06:00:00Z")).toBe(1); // 09:00 EEST
    expect(who(s, "2026-10-25T06:59:59Z")).toBe(1);
    expect(who(s, "2026-10-25T07:00:00Z")).toBe(2); // 09:00 EET
    const shift = onCallAt(s, t("2026-10-24T12:00:00Z"))!;
    expect((shift.end.getTime() - shift.start.getTime()) / 3_600_000).toBe(25);
  });

  it("weekly handovers in New York shift by an hour in UTC when DST starts", () => {
    const s = schedule("America/New_York", [rotation({ startDate: "2026-03-02", handoverTime: "10:00", participants: [1, 2] })]);
    expect(who(s, "2026-03-02T15:00:00Z")).toBe(1); // 10:00 EST
    expect(who(s, "2026-03-09T13:59:59Z")).toBe(1);
    expect(who(s, "2026-03-09T14:00:00Z")).toBe(2); // 10:00 EDT
  });

  it("a handover time that doesn't exist that day happens when the clock jumps past it", () => {
    const s = schedule("Europe/Athens", [rotation({ startDate: "2026-03-28", handoverTime: "03:30", lengthUnit: "day", participants: [1, 2] })]);
    expect(who(s, "2026-03-29T01:29:59Z")).toBe(1);
    expect(who(s, "2026-03-29T01:30:00Z")).toBe(2); // 04:30 EEST
    expect(who(s, "2026-03-30T00:30:00Z")).toBe(1); // back to 03:30 local the next day
  });

  it("a handover time that happens twice uses the first", () => {
    const s = schedule("Europe/Athens", [rotation({ startDate: "2026-10-24", handoverTime: "03:30", lengthUnit: "day", participants: [1, 2] })]);
    expect(who(s, "2026-10-25T00:29:59Z")).toBe(1);
    expect(who(s, "2026-10-25T00:30:00Z")).toBe(2);
    expect(who(s, "2026-10-25T01:30:00Z")).toBe(2); // the repeated 03:30 is not another handover
  });
});

describe("overrides", () => {
  const base = rotation({ participants: [1, 2, 3] });
  const o = (id: number, userId: number, start: string, end: string): OverrideSpec => ({ id, userId, startsAt: t(start), endsAt: t(end) });

  it("replace the rotation's responder for their window only", () => {
    const s = schedule("UTC", [base], [o(1, 9, "2026-12-08T00:00:00Z", "2026-12-10T00:00:00Z")]);
    expect(who(s, "2026-12-07T23:59:59Z")).toBe(1);
    expect(who(s, "2026-12-08T00:00:00Z")).toBe(9);
    expect(onCallAt(s, t("2026-12-09T00:00:00Z"))).toMatchObject({ source: "override", overrideId: 1, rotationIndex: null });
    expect(who(s, "2026-12-10T00:00:00Z")).toBe(1); // end is exclusive
  });

  it("cover gaps too (before the rotation starts)", () => {
    const s = schedule("UTC", [base], [o(1, 9, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")]);
    expect(who(s, "2026-12-01T12:00:00Z")).toBe(9);
    expect(who(schedule("UTC", [rotation({ participants: [] })], [o(1, 9, "2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z")]), "2026-12-01T12:00:00Z")).toBe(9);
  });

  it("overlapping: the most recently created override wins", () => {
    const vacation = o(1, 8, "2026-12-08T00:00:00Z", "2026-12-15T00:00:00Z");
    const sickCover = o(2, 9, "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z");
    const s = schedule("UTC", [base], [sickCover, vacation]); // order in the list doesn't matter
    expect(who(s, "2026-12-09T12:00:00Z")).toBe(8);
    expect(who(s, "2026-12-10T12:00:00Z")).toBe(9);
    expect(who(s, "2026-12-11T12:00:00Z")).toBe(8);
    expect(who(s, "2026-12-15T12:00:00Z")).toBe(2);
  });
});

describe("onCallTimeline", () => {
  it("lists final shifts with overrides cut in, and merges nothing across a handover", () => {
    const s = schedule(
      "UTC",
      [rotation({ participants: [1, 2] })],
      [{ id: 1, userId: 9, startsAt: t("2026-12-15T00:00:00Z"), endsAt: t("2026-12-16T00:00:00Z") }]
    );
    const segments = onCallTimeline(s, t("2026-12-06T00:00:00Z"), t("2026-12-22T00:00:00Z"));
    expect(segments.map((x) => [x.start.toISOString().slice(0, 13), x.userId, x.source])).toEqual([
      ["2026-12-06T00", null, "gap"],
      ["2026-12-07T09", 1, "rotation"],
      ["2026-12-14T09", 2, "rotation"],
      ["2026-12-15T00", 9, "override"],
      ["2026-12-16T00", 2, "rotation"],
      ["2026-12-21T09", 1, "rotation"],
    ]);
    expect(segments.at(-1)!.end.toISOString()).toBe("2026-12-22T00:00:00.000Z");
  });

  it("merges consecutive shifts of a one-person rotation", () => {
    const s = schedule("UTC", [rotation({ lengthUnit: "day", participants: [5] })]);
    const segments = onCallTimeline(s, t("2026-12-08T00:00:00Z"), t("2026-12-12T00:00:00Z"));
    expect(segments).toHaveLength(1);
    expect(segments[0].userId).toBe(5);
  });

  it("is empty for an empty window", () => {
    expect(onCallTimeline(schedule("UTC", [rotation()]), t("2026-12-08T00:00:00Z"), t("2026-12-08T00:00:00Z"))).toEqual([]);
  });

  it("follows DST in the calendar", () => {
    const s = schedule("Europe/Athens", [rotation({ startDate: "2026-03-27", lengthUnit: "day", participants: [1, 2] })]);
    const starts = onCallTimeline(s, t("2026-03-27T12:00:00Z"), t("2026-03-31T00:00:00Z")).map((x) => x.start.toISOString());
    expect(starts).toEqual([
      "2026-03-27T12:00:00.000Z",
      "2026-03-28T07:00:00.000Z",
      "2026-03-29T06:00:00.000Z",
      "2026-03-30T06:00:00.000Z",
    ]);
  });
});

describe("validation", () => {
  const valid = {
    name: "Payments primary",
    teamId: 1,
    timeZone: "Europe/Athens",
    rotations: [{ startDate: "2026-12-07", participants: [1, 2] }],
  };

  it("fills in defaults", () => {
    expect(onCallScheduleSchema.parse(valid).rotations[0]).toMatchObject({ handoverTime: "09:00", lengthUnit: "week", lengthCount: 1, endDate: null });
  });

  it("rejects unknown time zones, bad dates and times", () => {
    expect(onCallScheduleSchema.safeParse({ ...valid, timeZone: "Europe/Atlantis" }).success).toBe(false);
    expect(onCallScheduleSchema.safeParse({ ...valid, rotations: [{ startDate: "2026-02-30", participants: [1] }] }).success).toBe(false);
    expect(onCallScheduleSchema.safeParse({ ...valid, rotations: [{ startDate: "2026-12-07", handoverTime: "24:00", participants: [1] }] }).success).toBe(false);
  });

  it("rejects empty rotations, repeated members and end dates before the start", () => {
    expect(onCallScheduleSchema.safeParse({ ...valid, rotations: [{ startDate: "2026-12-07", participants: [] }] }).success).toBe(false);
    expect(onCallScheduleSchema.safeParse({ ...valid, rotations: [{ startDate: "2026-12-07", participants: [1, 1] }] }).success).toBe(false);
    expect(onCallScheduleSchema.safeParse({ ...valid, rotations: [{ startDate: "2026-12-07", endDate: "2026-12-07", participants: [1] }] }).success).toBe(false);
    expect(onCallScheduleSchema.safeParse({ ...valid, rotations: [] }).success).toBe(false);
  });

  it("validates overrides", () => {
    const ok = onCallOverrideSchema.parse({ userId: 3, startsAt: "2026-12-24T00:00:00+02:00", endsAt: "2026-12-27T00:00:00+02:00", reason: "holiday" });
    expect(ok.startsAt.toISOString()).toBe("2026-12-23T22:00:00.000Z");
    expect(onCallOverrideSchema.safeParse({ userId: 3, startsAt: "2026-12-24T00:00:00Z", endsAt: "2026-12-24T00:00:00Z" }).success).toBe(false);
    expect(onCallOverrideSchema.safeParse({ userId: 3, startsAt: "2026-12-24T00:00:00Z", endsAt: "2027-06-24T00:00:00Z" }).success).toBe(false);
    expect(onCallOverrideSchema.safeParse({ userId: 3, startsAt: "2026-12-24", endsAt: "2026-12-25" }).success).toBe(false);
    expect(onCallOverrideSchema.safeParse({ userId: 3, startsAt: "2026-12-24T00:00:00Z", endsAt: "2026-12-25T00:00:00Z", reason: "bored" }).success).toBe(false);
  });
});
