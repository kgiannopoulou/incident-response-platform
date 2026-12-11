"use client";

import { useMemo, useState, type FormEvent } from "react";
import {
  addDays,
  describeRotationLength,
  localDateOf,
  localParts,
  OVERRIDE_REASONS,
  zonedTimeToUtc,
  type OverrideReason,
  type RotationLengthUnit,
} from "@irp/shared";
import { Button, Card, cx, Empty, ErrorState, inputClass, Loading } from "@/components/ui";
import { apiFetch, post, put } from "@/lib/api";
import { useUser } from "@/lib/auth";
import { timeUntil } from "@/lib/format";
import { useApi } from "@/lib/use-api";
import { useNow } from "@/lib/use-now";
import type { OnCallSchedule, OnCallSegment } from "@/lib/types";

type Person = { id: number; name: string };
type RotationDraft = {
  name: string;
  startDate: string;
  endDate: string; // "" = open-ended
  handoverTime: string;
  lengthUnit: RotationLengthUnit;
  lengthCount: number;
  participants: number[];
};
type ScheduleDraft = { id: number | null; name: string; description: string; teamId: number; timeZone: string; rotations: RotationDraft[] };

const REASON_LABEL: Record<OverrideReason, string> = { holiday: "Holiday", sickness: "Sickness", vacation: "Vacation", other: "Other" };

// One colour per person, stable across the page.
const PERSON_COLORS = [
  "bg-sky-500/20 text-sky-200 ring-sky-500/40",
  "bg-violet-500/20 text-violet-200 ring-violet-500/40",
  "bg-emerald-500/20 text-emerald-200 ring-emerald-500/40",
  "bg-indigo-500/20 text-indigo-200 ring-indigo-500/40",
  "bg-pink-500/20 text-pink-200 ring-pink-500/40",
  "bg-teal-500/20 text-teal-200 ring-teal-500/40",
];
const personColor = (id: number) => PERSON_COLORS[id % PERSON_COLORS.length];
const OVERRIDE_STYLE = "bg-orange-500/20 text-orange-200 ring-orange-500/50";
const GAP_STYLE = "bg-red-500/10 text-red-300 ring-red-500/40";

const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const TIME_ZONES: string[] = (() => {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
  return supported?.length ? ["UTC", ...supported] : ["UTC", "Europe/London", "Europe/Athens", "America/New_York", "America/Los_Angeles", "Asia/Tokyo"];
})();

// Times shown in the schedule's own zone, which is where handovers are defined.
const fmtTime = (iso: string | Date, timeZone: string) =>
  new Date(iso).toLocaleTimeString([], { timeZone, hour: "2-digit", minute: "2-digit" });
const fmtDateTime = (iso: string | Date, timeZone: string) =>
  new Date(iso).toLocaleString([], { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

// "YYYY-MM-DDTHH:MM" for a datetime-local input, read in `timeZone`.
function localInputValue(at: Date, timeZone: string) {
  const p = localParts(at, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}
const inputToUtc = (value: string, timeZone: string) => zonedTimeToUtc(value.slice(0, 10), value.slice(11, 16), timeZone).toISOString();

function Responder({ segment, timeZone, large = false }: { segment: OnCallSegment | null; timeZone: string; large?: boolean }) {
  if (!segment || !segment.user) {
    return <span className={cx("rounded px-2 py-0.5 ring-1", GAP_STYLE, large ? "text-base font-semibold" : "text-xs")}>Nobody on call</span>;
  }
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className={cx("rounded px-2 py-0.5 ring-1", segment.source === "override" ? OVERRIDE_STYLE : personColor(segment.user.id), large ? "text-base font-semibold" : "text-xs")}>
        {segment.user.name}
      </span>
      {segment.source === "override" && <span className="text-xs text-orange-300">override</span>}
      {!large && <span className="text-xs text-zinc-500">{fmtDateTime(segment.start, timeZone)}</span>}
    </span>
  );
}

// "On call now" summary for one schedule.
function NowCard({ schedule, selected, onSelect, now }: { schedule: OnCallSchedule; selected: boolean; onSelect: () => void; now: number }) {
  const next = schedule.upcoming[0];
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cx(
        "rounded-lg border p-4 text-left transition",
        selected ? "border-zinc-400 bg-zinc-900" : "border-zinc-800 bg-zinc-900/60 hover:border-zinc-600"
      )}
    >
      <p className="text-xs uppercase tracking-wide text-zinc-500">
        {schedule.teamName} · {schedule.name}
      </p>
      <div className="mt-2">
        <Responder segment={schedule.current} timeZone={schedule.timeZone} large />
      </div>
      {schedule.current?.user && <p className="mt-2 text-xs text-zinc-500">Since {fmtDateTime(schedule.current.start, schedule.timeZone)}</p>}
      <p className="mt-1 text-xs text-zinc-400">
        {schedule.current && next ? (
          <>
            Hands over to <span className="text-zinc-200">{next.user?.name ?? "nobody"}</span> {timeUntil(next.start, now)}
          </>
        ) : schedule.current?.user ? (
          "No handover in the next 4 weeks"
        ) : next ? (
          <>
            {next.user?.name ?? "Nobody"} starts {timeUntil(next.start, now)}
          </>
        ) : (
          "No one scheduled"
        )}
      </p>
      <p className="mt-1 text-xs text-zinc-600">{schedule.timeZone}</p>
    </button>
  );
}

// Four weeks, Monday first, days in the schedule's time zone. Each day lists
// who is on call during it, overrides in orange, gaps in red.
function CalendarView({ schedule, segments, weekStart }: { schedule: OnCallSchedule; segments: OnCallSegment[]; weekStart: string }) {
  const tz = schedule.timeZone;
  const today = localDateOf(new Date(), tz);
  const days = Array.from({ length: 28 }, (_, i) => addDays(weekStart, i));
  return (
    <div>
      <div className="grid grid-cols-7 gap-1 text-center text-xs text-zinc-500">
        {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => (
          <div key={d}>{d}</div>
        ))}
      </div>
      <div className="mt-1 grid grid-cols-7 gap-1">
        {days.map((day) => {
          const dayStart = zonedTimeToUtc(day, "00:00", tz).getTime();
          const dayEnd = zonedTimeToUtc(addDays(day, 1), "00:00", tz).getTime();
          const inDay = segments.filter((s) => new Date(s.start).getTime() < dayEnd && new Date(s.end).getTime() > dayStart);
          return (
            <div key={day} className={cx("min-h-24 rounded border p-1.5", day === today ? "border-zinc-400 bg-zinc-800/60" : "border-zinc-800 bg-zinc-950/40")}>
              <p className={cx("text-xs", day === today ? "font-semibold text-zinc-100" : "text-zinc-500")}>
                {Number(day.slice(8, 10))}
                {day.slice(8, 10) === "01" || day === weekStart ? ` ${new Date(`${day}T12:00:00Z`).toLocaleString([], { month: "short", timeZone: "UTC" })}` : ""}
              </p>
              <ul className="mt-1 space-y-1">
                {inDay.map((s) => {
                  const startsToday = new Date(s.start).getTime() > dayStart;
                  const endsToday = new Date(s.end).getTime() < dayEnd;
                  return (
                    <li
                      key={`${s.start}-${s.user?.id ?? "gap"}`}
                      title={`${s.user?.name ?? "Nobody on call"}: ${fmtDateTime(s.start, tz)} → ${fmtDateTime(s.end, tz)}${s.source === "override" ? " (override)" : ""}`}
                      className={cx(
                        "truncate rounded px-1 py-0.5 text-[11px] ring-1",
                        s.source === "gap" ? GAP_STYLE : s.source === "override" ? OVERRIDE_STYLE : personColor(s.user!.id)
                      )}
                    >
                      {startsToday && <span className="opacity-70">{fmtTime(s.start, tz)} </span>}
                      {s.user?.name ?? "Gap"}
                      {endsToday && !startsToday && <span className="opacity-70"> –{fmtTime(s.end, tz)}</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-xs text-zinc-500">
        Times in {tz}. <span className="text-orange-300">Orange</span> = override, <span className="text-red-300">red</span> = nobody on call.
      </p>
    </div>
  );
}

function OverrideForm({ schedule, users, onSaved }: { schedule: OnCallSchedule; users: Person[]; onSaved: () => void }) {
  const tz = schedule.timeZone;
  const [userId, setUserId] = useState(0);
  const [startsAt, setStartsAt] = useState(() => localInputValue(new Date(), tz));
  const [endsAt, setEndsAt] = useState(() => localInputValue(new Date(Date.now() + 86_400_000), tz));
  const [reason, setReason] = useState<OverrideReason>("vacation");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await post(`/on-call/schedules/${schedule.id}/overrides`, {
        userId,
        startsAt: inputToUtc(startsAt, tz),
        endsAt: inputToUtc(endsAt, tz),
        reason,
        note,
      });
      setNote("");
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-2 rounded-md border border-zinc-800 p-3">
      <p className="text-sm font-medium text-zinc-200">Add an override</p>
      {error && <ErrorState message={error} />}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-zinc-400">
          Who covers
          <select required className={inputClass} value={userId || ""} onChange={(e) => setUserId(Number(e.target.value))}>
            <option value="">Choose a person…</option>
            {users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-zinc-400">
          Reason
          <select className={inputClass} value={reason} onChange={(e) => setReason(e.target.value as OverrideReason)}>
            {OVERRIDE_REASONS.map((r) => (
              <option key={r} value={r}>
                {REASON_LABEL[r]}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-zinc-400">
          From ({tz})
          <input type="datetime-local" required className={inputClass} value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
        </label>
        <label className="text-xs text-zinc-400">
          Until ({tz})
          <input type="datetime-local" required className={inputClass} value={endsAt} onChange={(e) => setEndsAt(e.target.value)} />
        </label>
      </div>
      <input className={inputClass} placeholder="Note (optional), e.g. Sam on holiday" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      <Button type="submit" disabled={saving || !userId}>
        Add override
      </Button>
    </form>
  );
}

function RotationEditor({
  rotation,
  index,
  users,
  onChange,
  onRemove,
}: {
  rotation: RotationDraft;
  index: number;
  users: Person[];
  onChange: (r: RotationDraft) => void;
  onRemove?: () => void;
}) {
  const nameOf = (id: number) => users.find((u) => u.id === id)?.name ?? "?";
  const move = (from: number, to: number) => {
    const participants = [...rotation.participants];
    const [item] = participants.splice(from, 1);
    participants.splice(to, 0, item);
    onChange({ ...rotation, participants });
  };
  return (
    <li className="space-y-2 rounded-md border border-zinc-800 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          className={`${inputClass} w-48`}
          aria-label={`Rotation ${index + 1} name`}
          value={rotation.name}
          onChange={(e) => onChange({ ...rotation, name: e.target.value })}
        />
        {index > 0 && <span className="text-xs text-zinc-500">overrides the rotations above it while it runs</span>}
        {onRemove && (
          <button type="button" className="ml-auto text-xs text-zinc-500 hover:text-red-300" onClick={onRemove}>
            Remove rotation
          </button>
        )}
      </div>
      <div className="grid gap-2 sm:grid-cols-4">
        <label className="text-xs text-zinc-400">
          Starts on
          <input type="date" required className={inputClass} value={rotation.startDate} onChange={(e) => onChange({ ...rotation, startDate: e.target.value })} />
        </label>
        <label className="text-xs text-zinc-400">
          Handover time
          <input type="time" required className={inputClass} value={rotation.handoverTime} onChange={(e) => onChange({ ...rotation, handoverTime: e.target.value })} />
        </label>
        <label className="text-xs text-zinc-400">
          Each shift lasts
          <span className="flex gap-1">
            <input
              type="number"
              min={1}
              max={52}
              aria-label="Shift length"
              className={`${inputClass} w-16`}
              value={rotation.lengthCount}
              onChange={(e) => onChange({ ...rotation, lengthCount: Number(e.target.value) })}
            />
            <select className={inputClass} aria-label="Shift length unit" value={rotation.lengthUnit} onChange={(e) => onChange({ ...rotation, lengthUnit: e.target.value as RotationLengthUnit })}>
              <option value="day">day(s)</option>
              <option value="week">week(s)</option>
            </select>
          </span>
        </label>
        <label className="text-xs text-zinc-400">
          Ends on (optional)
          <input type="date" className={inputClass} value={rotation.endDate} onChange={(e) => onChange({ ...rotation, endDate: e.target.value })} />
        </label>
      </div>
      <div>
        <p className="text-xs text-zinc-400">Members, in hand-over order</p>
        <ol className="mt-1 space-y-1">
          {rotation.participants.map((id, i) => (
            <li key={id} className="flex items-center gap-2 text-sm">
              <span className="w-5 text-right text-xs text-zinc-500">{i + 1}.</span>
              <span className={cx("rounded px-2 py-0.5 text-xs ring-1", personColor(id))}>{nameOf(id)}</span>
              <button type="button" aria-label="Move up" disabled={i === 0} className="text-xs text-zinc-500 hover:text-zinc-100 disabled:opacity-30" onClick={() => move(i, i - 1)}>
                ↑
              </button>
              <button
                type="button"
                aria-label="Move down"
                disabled={i === rotation.participants.length - 1}
                className="text-xs text-zinc-500 hover:text-zinc-100 disabled:opacity-30"
                onClick={() => move(i, i + 1)}
              >
                ↓
              </button>
              <button
                type="button"
                aria-label={`Remove ${nameOf(id)}`}
                className="text-xs text-zinc-500 hover:text-red-300"
                onClick={() => onChange({ ...rotation, participants: rotation.participants.filter((p) => p !== id) })}
              >
                ×
              </button>
            </li>
          ))}
        </ol>
        <select
          aria-label={`Add a member to rotation ${index + 1}`}
          className="mt-1 rounded-md border border-zinc-700 bg-zinc-950 px-2 py-0.5 text-xs text-zinc-300"
          value=""
          onChange={(e) => onChange({ ...rotation, participants: [...rotation.participants, Number(e.target.value)] })}
        >
          <option value="">+ Add member…</option>
          {users
            .filter((u) => !rotation.participants.includes(u.id))
            .map((u) => (
              <option key={u.id} value={u.id}>
                {u.name}
              </option>
            ))}
        </select>
      </div>
    </li>
  );
}

function ScheduleEditor({
  draft,
  setDraft,
  users,
  teams,
  onSaved,
  onCancel,
}: {
  draft: ScheduleDraft;
  setDraft: (d: ScheduleDraft) => void;
  users: Person[];
  teams: (Person & { members: Person[] })[];
  onSaved: (id: number) => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const body = {
        name: draft.name,
        description: draft.description,
        teamId: draft.teamId,
        timeZone: draft.timeZone,
        rotations: draft.rotations.map((r) => ({ ...r, endDate: r.endDate || null })),
      };
      const res = draft.id
        ? await put<{ schedule: OnCallSchedule }>(`/on-call/schedules/${draft.id}`, body)
        : await post<{ schedule: OnCallSchedule }>("/on-call/schedules", body);
      onSaved(res.schedule.id);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const updateRotation = (i: number, r: RotationDraft) => setDraft({ ...draft, rotations: draft.rotations.map((x, j) => (j === i ? r : x)) });

  return (
    <form onSubmit={save} className="space-y-3">
      {error && <ErrorState message={error} />}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-xs text-zinc-400">
          Name
          <input className={inputClass} required minLength={2} placeholder="e.g. Payments primary" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
        </label>
        <label className="text-xs text-zinc-400">
          Team
          <select
            required
            className={inputClass}
            value={draft.teamId || ""}
            onChange={(e) => {
              const teamId = Number(e.target.value);
              const team = teams.find((t) => t.id === teamId);
              // Starting a new schedule: seed the first rotation with the team's members.
              const rotations =
                !draft.id && draft.rotations.length === 1 && draft.rotations[0].participants.length === 0 && team
                  ? [{ ...draft.rotations[0], participants: team.members.map((m) => m.id) }]
                  : draft.rotations;
              setDraft({ ...draft, teamId, rotations });
            }}
          >
            <option value="">Choose a team…</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-zinc-400">
          Time zone (handover times and dates use it)
          <input className={inputClass} required list="time-zones" value={draft.timeZone} onChange={(e) => setDraft({ ...draft, timeZone: e.target.value })} />
          <datalist id="time-zones">
            {TIME_ZONES.map((tz) => (
              <option key={tz} value={tz} />
            ))}
          </datalist>
        </label>
        <label className="text-xs text-zinc-400">
          Description
          <input className={inputClass} placeholder="Optional" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
        </label>
      </div>
      <ol className="space-y-2">
        {draft.rotations.map((r, i) => (
          <RotationEditor
            key={i}
            rotation={r}
            index={i}
            users={users}
            onChange={(next) => updateRotation(i, next)}
            onRemove={draft.rotations.length > 1 ? () => setDraft({ ...draft, rotations: draft.rotations.filter((_, j) => j !== i) }) : undefined}
          />
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="ghost"
          disabled={draft.rotations.length >= 5}
          onClick={() => setDraft({ ...draft, rotations: [...draft.rotations, { ...newRotation(draft.timeZone), name: "Cover" }] })}
        >
          + Add rotation layer
        </Button>
        <Button type="submit" disabled={saving} className="ml-auto">
          {draft.id ? "Save schedule" : "Create schedule"}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const newRotation = (timeZone: string): RotationDraft => ({
  name: "Primary",
  startDate: localDateOf(new Date(), timeZone),
  endDate: "",
  handoverTime: "09:00",
  lengthUnit: "week",
  lengthCount: 1,
  participants: [],
});

function ScheduleDetail({
  schedule,
  isAdmin,
  users,
  onEdit,
  onChanged,
}: {
  schedule: OnCallSchedule;
  isAdmin: boolean;
  users: Person[];
  onEdit: () => void;
  onChanged: () => void;
}) {
  const tz = schedule.timeZone;
  // Calendar window: the current local week's Monday, four weeks.
  const weekStart = useMemo(() => {
    const today = localDateOf(new Date(), tz);
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay();
    return addDays(today, -((dow + 6) % 7));
  }, [tz]);
  const from = zonedTimeToUtc(weekStart, "00:00", tz).toISOString();
  const to = zonedTimeToUtc(addDays(weekStart, 28), "00:00", tz).toISOString();
  const timeline = useApi<{ segments: OnCallSegment[] }>(`/on-call/schedules/${schedule.id}/timeline?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  const [error, setError] = useState<string | null>(null);

  const changed = () => {
    timeline.reload();
    onChanged();
  };

  async function removeOverride(id: number) {
    setError(null);
    try {
      await apiFetch(`/on-call/schedules/${schedule.id}/overrides/${id}`, { method: "DELETE" });
      changed();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  async function removeSchedule() {
    setError(null);
    try {
      await apiFetch(`/on-call/schedules/${schedule.id}`, { method: "DELETE" });
      onChanged();
    } catch (err) {
      setError((err as Error).message);
    }
  }

  return (
    <div className="space-y-4">
      {error && <ErrorState message={error} />}
      <div className="grid gap-4 lg:grid-cols-3">
        <Card
          className="lg:col-span-2"
          title={`${schedule.name} — calendar`}
          actions={
            isAdmin && (
              <div className="flex gap-2">
                <Button variant="ghost" onClick={onEdit}>
                  Edit
                </Button>
                <Button variant="ghost" disabled={schedule.policies.length > 0} title={schedule.policies.length ? "Paged by an escalation policy" : undefined} onClick={removeSchedule}>
                  Delete
                </Button>
              </div>
            )
          }
        >
          {timeline.error ? (
            <ErrorState message={timeline.error} onRetry={timeline.reload} />
          ) : !timeline.data ? (
            <Loading />
          ) : (
            <CalendarView schedule={schedule} segments={timeline.data.segments} weekStart={weekStart} />
          )}
        </Card>

        <div className="space-y-4">
          <Card title="Upcoming">
            {schedule.upcoming.length === 0 ? (
              <Empty>No handovers in the next 4 weeks.</Empty>
            ) : (
              <ol className="space-y-2">
                {schedule.upcoming.map((s) => (
                  <li key={s.start} className="flex flex-col gap-0.5">
                    <Responder segment={s} timeZone={tz} />
                    <span className="text-xs text-zinc-500">until {fmtDateTime(s.end, tz)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>

          <Card title="Rotations">
            <ul className="space-y-3 text-sm">
              {schedule.rotations.map((r) => (
                <li key={r.id}>
                  <p className="font-medium text-zinc-200">{r.name}</p>
                  <p className="text-xs text-zinc-400">
                    {describeRotationLength(r)} · hands over at {r.handoverTime} {tz} · from {r.startDate}
                    {r.endDate ? ` until ${r.endDate}` : ""}
                  </p>
                  <p className="mt-1 flex flex-wrap gap-1">
                    {r.participants.length === 0 ? (
                      <span className={cx("rounded px-1.5 py-0.5 text-xs ring-1", GAP_STYLE)}>No members</span>
                    ) : (
                      r.participants.map((p) => (
                        <span key={p.id} className={cx("rounded px-1.5 py-0.5 text-xs ring-1", personColor(p.id))}>
                          {p.name}
                        </span>
                      ))
                    )}
                  </p>
                </li>
              ))}
            </ul>
            <p className="mt-3 border-t border-zinc-800 pt-2 text-xs text-zinc-500">
              Paged by: {schedule.policies.length ? schedule.policies.map((p) => p.name).join(", ") : "no escalation policy yet — add it as a step target"}
            </p>
          </Card>
        </div>
      </div>

      <Card title="Overrides">
        {schedule.overrides.length === 0 ? (
          <Empty>No current or upcoming overrides.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-zinc-500">
              <tr>
                <th className="py-1 font-normal">Who covers</th>
                <th className="py-1 font-normal">From</th>
                <th className="py-1 font-normal">Until</th>
                <th className="py-1 font-normal">Reason</th>
                <th className="py-1 font-normal" />
              </tr>
            </thead>
            <tbody>
              {schedule.overrides.map((o) => (
                <tr key={o.id} className="border-t border-zinc-800">
                  <td className="py-1.5">
                    <span className={cx("rounded px-1.5 py-0.5 text-xs ring-1", OVERRIDE_STYLE)}>{o.userName}</span>
                  </td>
                  <td className="py-1.5 text-zinc-300">{fmtDateTime(o.startsAt, tz)}</td>
                  <td className="py-1.5 text-zinc-300">{fmtDateTime(o.endsAt, tz)}</td>
                  <td className="py-1.5 text-zinc-400">
                    {REASON_LABEL[o.reason]}
                    {o.note && <span className="text-zinc-500"> — {o.note}</span>}
                  </td>
                  <td className="py-1.5 text-right">
                    {isAdmin && (
                      <button type="button" className="text-xs text-zinc-500 hover:text-red-300" onClick={() => removeOverride(o.id)}>
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {isAdmin && (
          <div className="mt-3">
            <OverrideForm key={schedule.id} schedule={schedule} users={users} onSaved={changed} />
          </div>
        )}
        <p className="mt-2 text-xs text-zinc-500">When overrides overlap, the most recently added one is on call.</p>
      </Card>
    </div>
  );
}

export default function OnCallPage() {
  const user = useUser();
  const isAdmin = user?.role === "admin";
  const now = useNow(30_000);
  const schedules = useApi<{ schedules: OnCallSchedule[] }>("/on-call/schedules");
  const users = useApi<{ users: Person[] }>("/users");
  const teams = useApi<{ teams: (Person & { members: Person[] })[] }>("/teams");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draft, setDraft] = useState<ScheduleDraft | null>(null);

  const list = schedules.data?.schedules ?? [];
  const selected = list.find((s) => s.id === selectedId) ?? list[0] ?? null;

  const edit = (s: OnCallSchedule) =>
    setDraft({
      id: s.id,
      name: s.name,
      description: s.description,
      teamId: s.teamId,
      timeZone: s.timeZone,
      rotations: s.rotations.map((r) => ({
        name: r.name,
        startDate: r.startDate,
        endDate: r.endDate ?? "",
        handoverTime: r.handoverTime,
        lengthUnit: r.lengthUnit,
        lengthCount: r.lengthCount,
        participants: r.participants.map((p) => p.id),
      })),
    });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">On-call</h1>
          <p className="text-sm text-zinc-400">
            Who is on call for each team. Escalation steps that target a schedule page whoever is on call at the moment the step runs.
          </p>
        </div>
        {isAdmin && !draft && (
          <Button onClick={() => setDraft({ id: null, name: "", description: "", teamId: 0, timeZone: browserTimeZone(), rotations: [newRotation(browserTimeZone())] })}>
            New schedule
          </Button>
        )}
      </div>

      {draft && (
        <Card title={draft.id ? `Edit ${draft.name}` : "New on-call schedule"}>
          <ScheduleEditor
            draft={draft}
            setDraft={setDraft}
            users={users.data?.users ?? []}
            teams={teams.data?.teams ?? []}
            onCancel={() => setDraft(null)}
            onSaved={(id) => {
              setDraft(null);
              setSelectedId(id);
              schedules.reload();
            }}
          />
        </Card>
      )}

      {schedules.error ? (
        <ErrorState message={schedules.error} onRetry={schedules.reload} />
      ) : schedules.loading ? (
        <Loading />
      ) : list.length === 0 ? (
        <Empty>No on-call schedules yet.{isAdmin ? " Create one, then add it to an escalation policy step." : ""}</Empty>
      ) : (
        <>
          <section aria-label="On call now" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {list.map((s) => (
              <NowCard key={s.id} schedule={s} selected={s.id === selected?.id} onSelect={() => setSelectedId(s.id)} now={now} />
            ))}
          </section>
          {selected && (
            <ScheduleDetail key={selected.id} schedule={selected} isAdmin={isAdmin} users={users.data?.users ?? []} onEdit={() => edit(selected)} onChanged={schedules.reload} />
          )}
        </>
      )}
    </div>
  );
}
