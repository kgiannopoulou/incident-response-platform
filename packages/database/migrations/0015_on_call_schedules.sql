-- On-call scheduling.
--
--   on_call_schedules 1──n on_call_rotations 1──n on_call_participants
--                     1──n on_call_overrides
--
-- A schedule belongs to a team and has a time zone. Each rotation hands
-- over every N days or weeks at a local time (09:00 in the schedule's time
-- zone, whatever the UTC offset is that day), starting on a local date.
-- Participants take turns in position order. Overrides put someone else on
-- call for a fixed UTC window (holiday, sickness, vacation).
--
-- Who is on call is never stored: it is calculated from these rows when it
-- is needed (packages/shared/src/oncall.ts). Escalation steps can target a
-- schedule, and the worker resolves it to a person when the step is paged,
-- so a page that goes out after a handover reaches the new responder.

CREATE TABLE on_call_schedules (
  id SERIAL PRIMARY KEY,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 100),
  description TEXT NOT NULL DEFAULT '',
  -- IANA name (validated by the API); calendar maths happens in this zone.
  time_zone TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name)
);
CREATE INDEX on_call_schedules_team_idx ON on_call_schedules (team_id);

CREATE TABLE on_call_rotations (
  id SERIAL PRIMARY KEY,
  schedule_id INTEGER NOT NULL REFERENCES on_call_schedules(id) ON DELETE CASCADE,
  -- Layer order: when two rotations are active at once, the higher position wins.
  position INTEGER NOT NULL CHECK (position >= 1),
  name TEXT NOT NULL DEFAULT 'Rotation',
  -- Local calendar date and time of the first handover, in the schedule's zone.
  start_date DATE NOT NULL,
  end_date DATE CHECK (end_date IS NULL OR end_date > start_date),
  handover_time TIME NOT NULL DEFAULT '09:00',
  length_unit TEXT NOT NULL DEFAULT 'week' CHECK (length_unit IN ('day', 'week')),
  length_count INTEGER NOT NULL DEFAULT 1 CHECK (length_count BETWEEN 1 AND 52),
  UNIQUE (schedule_id, position)
);

CREATE TABLE on_call_participants (
  id SERIAL PRIMARY KEY,
  rotation_id INTEGER NOT NULL REFERENCES on_call_rotations(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Turn order, 1-based.
  position INTEGER NOT NULL CHECK (position >= 1),
  UNIQUE (rotation_id, position),
  UNIQUE (rotation_id, user_id)
);

CREATE TABLE on_call_overrides (
  id SERIAL PRIMARY KEY,
  schedule_id INTEGER NOT NULL REFERENCES on_call_schedules(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL DEFAULT 'other' CHECK (reason IN ('holiday', 'sickness', 'vacation', 'other')),
  note TEXT NOT NULL DEFAULT '',
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX on_call_overrides_window_idx ON on_call_overrides (schedule_id, ends_at);

-- Escalation steps can now page "whoever is on call for schedule X". A
-- schedule that a policy still uses can't be deleted (RESTRICT): silently
-- dropping the target could leave a step that pages nobody.
ALTER TABLE escalation_step_targets ADD COLUMN schedule_id INTEGER REFERENCES on_call_schedules(id) ON DELETE RESTRICT;
ALTER TABLE escalation_step_targets DROP CONSTRAINT escalation_step_targets_target_type_check;
ALTER TABLE escalation_step_targets ADD CONSTRAINT escalation_step_targets_target_type_check
  CHECK (target_type IN ('user', 'team', 'on_call_schedule'));
ALTER TABLE escalation_step_targets DROP CONSTRAINT escalation_step_targets_shape;
ALTER TABLE escalation_step_targets ADD CONSTRAINT escalation_step_targets_shape CHECK (
  (target_type = 'user' AND user_id IS NOT NULL AND team_id IS NULL AND schedule_id IS NULL) OR
  (target_type = 'team' AND team_id IS NOT NULL AND user_id IS NULL AND schedule_id IS NULL) OR
  (target_type = 'on_call_schedule' AND schedule_id IS NOT NULL AND user_id IS NULL AND team_id IS NULL)
);
CREATE UNIQUE INDEX escalation_step_targets_schedule_idx ON escalation_step_targets (step_id, schedule_id) WHERE schedule_id IS NOT NULL;
