-- Service dependency map (docs/service-map.md).
--
-- service_dependencies (0013) recorded "service_id depends on
-- depends_on_service_id" for the incident investigator. The map needs more
-- from each edge:
--
--   id               so one dependency can be addressed (DELETE /dependencies/:id)
--   organization_id  tenant ownership, enforced by the database: both ends must
--                    be services of that organization (composite foreign keys)
--   kind             what the relationship is (api, database, queue, ...)
--   criticality      hard: the dependent can't work without it
--                    soft: the dependent degrades or falls back without it
--   description      free text ("reads sessions", "publishes order events")
--   created_by       who added it (the audit log has the details)
--
-- Self-dependencies stay forbidden by a CHECK. Cycles are refused by the API
-- (a recursive check while holding a per-organization advisory lock, so two
-- concurrent requests can't each add half of a cycle). Graph code still
-- tolerates cycles: rows written before this migration, or by hand, may
-- contain them.

ALTER TABLE services ADD CONSTRAINT services_org_id_key UNIQUE (organization_id, id);

ALTER TABLE service_dependencies
  ADD COLUMN id              BIGSERIAL,
  ADD COLUMN organization_id INTEGER,
  ADD COLUMN kind            TEXT NOT NULL DEFAULT 'api',
  ADD COLUMN criticality     TEXT NOT NULL DEFAULT 'hard',
  ADD COLUMN description     TEXT NOT NULL DEFAULT '',
  ADD COLUMN created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL;

UPDATE service_dependencies d SET organization_id = s.organization_id FROM services s WHERE s.id = d.service_id;
-- An edge whose ends were in different organizations can't have been made
-- through the API (it checked), but the old schema didn't forbid it.
DELETE FROM service_dependencies d USING services s
  WHERE s.id = d.depends_on_service_id AND s.organization_id <> d.organization_id;

ALTER TABLE service_dependencies
  ALTER COLUMN organization_id SET NOT NULL,
  DROP CONSTRAINT service_dependencies_pkey,
  ADD PRIMARY KEY (id),
  ADD CONSTRAINT service_dependencies_pair_key UNIQUE (service_id, depends_on_service_id),
  DROP CONSTRAINT service_dependencies_service_id_fkey,
  DROP CONSTRAINT service_dependencies_depends_on_service_id_fkey,
  ADD CONSTRAINT service_dependencies_service_fkey
    FOREIGN KEY (organization_id, service_id) REFERENCES services (organization_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT service_dependencies_depends_on_fkey
    FOREIGN KEY (organization_id, depends_on_service_id) REFERENCES services (organization_id, id) ON DELETE CASCADE,
  ADD CONSTRAINT service_dependencies_kind_check
    CHECK (kind IN ('api', 'database', 'cache', 'queue', 'storage', 'auth', 'third_party', 'other')),
  ADD CONSTRAINT service_dependencies_criticality_check CHECK (criticality IN ('hard', 'soft')),
  ADD CONSTRAINT service_dependencies_description_check CHECK (char_length(description) <= 200);

CREATE INDEX service_dependencies_org ON service_dependencies (organization_id);
