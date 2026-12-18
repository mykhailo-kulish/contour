// Schema DDL — the five Data Objects the engine owns, with full-text search
// (tsvector + GIN) and proper field indexes. Applied idempotently at startup
// and by the migrate script (Local start composition).
//
// There is no "model": an element's scope is its System — system_id for every
// element but a System, and the System's own id for a System (COALESCE below).
// Names are unique within that scope (the System's own name included), and
// System names are unique among Systems, so a name always resolves to exactly
// one element of a System (Requirement: Element Name Is Unique Within Its System).
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS contour_element (
  id            uuid PRIMARY KEY,
  name          varchar(512) NOT NULL,
  version       integer NOT NULL DEFAULT 1,
  system_id     uuid,
  element_type  varchar(32) NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
-- Migration from the model-scoped schema (v0.5.0): the model is replaced by the System.
ALTER TABLE contour_element DROP COLUMN IF EXISTS model_id;
CREATE INDEX IF NOT EXISTS ix_element_type   ON contour_element (element_type);
CREATE INDEX IF NOT EXISTS ix_element_system ON contour_element (system_id);
CREATE INDEX IF NOT EXISTS ix_element_name   ON contour_element (name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_element_name_in_system
  ON contour_element ((COALESCE(system_id, id)), name);
CREATE UNIQUE INDEX IF NOT EXISTS uq_system_name
  ON contour_element (name) WHERE system_id IS NULL;

CREATE TABLE IF NOT EXISTS contour_relationship (
  id              uuid PRIMARY KEY,
  from_element_id uuid NOT NULL REFERENCES contour_element(id) ON DELETE CASCADE,
  to_element_id   uuid NOT NULL REFERENCES contour_element(id) ON DELETE CASCADE,
  verb            varchar(32) NOT NULL,
  CONSTRAINT uq_rel_edge UNIQUE (from_element_id, to_element_id, verb)
);
ALTER TABLE contour_relationship DROP COLUMN IF EXISTS model_id;
CREATE INDEX IF NOT EXISTS ix_rel_from  ON contour_relationship (from_element_id);
CREATE INDEX IF NOT EXISTS ix_rel_to    ON contour_relationship (to_element_id);

CREATE TABLE IF NOT EXISTS contour_record (
  id          uuid PRIMARY KEY,
  element_id  uuid NOT NULL REFERENCES contour_element(id) ON DELETE CASCADE,
  body        jsonb NOT NULL DEFAULT '{}'::jsonb,
  search_text text NOT NULL DEFAULT '',
  search_tsv  tsvector
);
CREATE UNIQUE INDEX IF NOT EXISTS ix_record_element ON contour_record (element_id);
CREATE INDEX IF NOT EXISTS ix_record_tsv ON contour_record USING gin (search_tsv);

CREATE TABLE IF NOT EXISTS contour_requirement (
  id          uuid PRIMARY KEY,
  name        varchar(512) NOT NULL,
  description text NOT NULL,
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  search_tsv  tsvector
);
CREATE INDEX IF NOT EXISTS ix_requirement_tsv ON contour_requirement USING gin (search_tsv);

CREATE TABLE IF NOT EXISTS contour_guardrail (
  id          uuid PRIMARY KEY,
  name        varchar(512) NOT NULL,
  description text NOT NULL,
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  search_tsv  tsvector
);
CREATE INDEX IF NOT EXISTS ix_guardrail_tsv ON contour_guardrail USING gin (search_tsv);

-- Append-only history. Store Element and Store Requirement/Guardrail copy the record body (or
-- description) they are about to replace into these tables, at its current version, BEFORE the
-- live row advances — so every prior revision is kept and Diff Element has a "before" to compare
-- an "after" against (Requirement: Record History Is Kept; Guardrail: History Is Append Only).
-- The live row remains the current version; these tables hold only the superseded ones.
CREATE TABLE IF NOT EXISTS contour_element_version (
  element_id  uuid NOT NULL,
  version     integer NOT NULL,
  body        jsonb NOT NULL,
  change_note text,
  changed_by  varchar(64),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (element_id, version)
);
CREATE INDEX IF NOT EXISTS ix_element_version_element ON contour_element_version (element_id);

CREATE TABLE IF NOT EXISTS contour_definition_version (
  definition_id uuid NOT NULL,
  kind          varchar(16) NOT NULL,
  version       integer NOT NULL,
  description   text NOT NULL,
  change_note   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (definition_id, version)
);
CREATE INDEX IF NOT EXISTS ix_definition_version_def ON contour_definition_version (definition_id);

-- Version rows are complete and self-describing (Requirements: Every Version Carries Its Own
-- Provenance, Version History Is Complete, Deleted Elements Keep Their History). Every write appends
-- the version it creates — the current one included — with its own note, author and time; a delete
-- appends a final row marked deleted. The element FK is dropped so history outlives its element
-- (Guardrail: History Is Append Only). created_at stays the time the row was written; authored_at
-- is when that version came into being (they differ only for rows written before this change).
ALTER TABLE contour_element_version DROP CONSTRAINT IF EXISTS contour_element_version_element_id_fkey;
ALTER TABLE contour_element_version
  ADD COLUMN IF NOT EXISTS authored_at   timestamptz,
  ADD COLUMN IF NOT EXISTS name          varchar(512),
  ADD COLUMN IF NOT EXISTS element_type  varchar(32),
  ADD COLUMN IF NOT EXISTS system_id     uuid,
  ADD COLUMN IF NOT EXISTS relationships jsonb,
  ADD COLUMN IF NOT EXISTS change_set_id uuid,
  ADD COLUMN IF NOT EXISTS deleted       boolean NOT NULL DEFAULT false;
ALTER TABLE contour_definition_version
  ADD COLUMN IF NOT EXISTS authored_at   timestamptz,
  ADD COLUMN IF NOT EXISTS name          varchar(512),
  ADD COLUMN IF NOT EXISTS changed_by    varchar(64),
  ADD COLUMN IF NOT EXISTS change_set_id uuid,
  ADD COLUMN IF NOT EXISTS deleted       boolean NOT NULL DEFAULT false;

-- One-time data migrations already applied to this database (see migrate.ts).
CREATE TABLE IF NOT EXISTS contour_schema_migration (
  id         varchar(128) PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);

-- Change Sets (Data Objects: Contour Change Set, Contour Staged Change). A Change Set belongs to one
-- System (Change Set Stays In One System); its staged changes are held here, apart from the
-- model's current state, until it commits (Draft Changes Never Affect Current State). The System
-- is not a foreign key, so a Change Set stays on record if its System is later removed.
CREATE TABLE IF NOT EXISTS contour_change_set (
  id             uuid PRIMARY KEY,
  system_id      uuid NOT NULL,
  title          varchar(512) NOT NULL,
  ticket         varchar(128),
  status         varchar(16) NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'committed', 'implemented', 'abandoned')),
  opened_by      varchar(64),
  opened_at      timestamptz NOT NULL DEFAULT now(),
  committed_at   timestamptz,
  implemented_at timestamptz,
  abandoned_at   timestamptz,
  revision       varchar(128)
);
CREATE INDEX IF NOT EXISTS ix_change_set_system ON contour_change_set (system_id, opened_at DESC);

-- One staged store or delete per target per Change Set; staging the same target again replaces the
-- payload but keeps the version the first staging was based on, so a moved baseline is still seen.
CREATE TABLE IF NOT EXISTS contour_staged_change (
  change_set_id uuid NOT NULL REFERENCES contour_change_set(id) ON DELETE CASCADE,
  target_kind   varchar(16) NOT NULL CHECK (target_kind IN ('Element', 'Requirement', 'Guardrail', 'Bundle')),
  target_id     uuid NOT NULL,
  operation     varchar(8) NOT NULL CHECK (operation IN ('store', 'delete')),
  base_version  integer NOT NULL,
  payload       jsonb,
  change_note   text,
  seq           bigserial,
  staged_at     timestamptz NOT NULL DEFAULT now(),
  staged_by     varchar(64),
  PRIMARY KEY (change_set_id, target_kind, target_id)
);
CREATE INDEX IF NOT EXISTS ix_staged_change_target ON contour_staged_change (target_kind, target_id);
-- Console Writes Name Their Modeler: who staged each change (added after the table was created).
ALTER TABLE contour_staged_change ADD COLUMN IF NOT EXISTS staged_by varchar(64);
CREATE INDEX IF NOT EXISTS ix_element_version_change_set ON contour_element_version (change_set_id)
  WHERE change_set_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_definition_version_change_set ON contour_definition_version (change_set_id)
  WHERE change_set_id IS NOT NULL;

-- Git linkage. A Change Set belongs to one System, but a System's Components live in different
-- repositories, so a Change Set carries any number of branch refs (none while a top-down design is
-- still ephemeral). Once refs are registered, the Change Set is implemented only when every ref has
-- merged into its repository's main branch. The engine never talks to git: merges are reported by a
-- webhook or by the Report Branch Merged tool.
CREATE TABLE IF NOT EXISTS contour_change_set_ref (
  id            uuid PRIMARY KEY,
  change_set_id uuid NOT NULL REFERENCES contour_change_set(id) ON DELETE CASCADE,
  component_id  uuid,
  repository    varchar(512) NOT NULL,
  branch        varchar(256) NOT NULL,
  base_sha      varchar(64),
  head_sha      varchar(64),
  pr_url        text,
  merge_sha     varchar(64),
  merged_at     timestamptz,
  registered_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (change_set_id, repository, branch)
);
CREATE INDEX IF NOT EXISTS ix_change_set_ref_branch ON contour_change_set_ref (repository, branch);

-- The baseline a Component's record is anchored to: the main-branch revision it was last merged or
-- verified at. Moved only by a merged ref (or an explicit Set Baseline).
CREATE TABLE IF NOT EXISTS contour_component_baseline (
  component_id  uuid PRIMARY KEY,
  repository    varchar(512) NOT NULL,
  branch        varchar(256) NOT NULL DEFAULT 'main',
  revision      varchar(64) NOT NULL,
  change_set_id uuid,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

-- Contour v0.7: homes, Bundles, category and status (contour.md 3.6).
-- A Requirement or Guardrail has exactly one home: a System (system_id) or a global Bundle
-- (bundle_id). Names are unique within the home, not across the model. The "exactly one home"
-- constraint is added by the v0.7 data migration, after it has homed the rows that predate it.
CREATE TABLE IF NOT EXISTS contour_bundle (
  id          uuid PRIMARY KEY,
  name        varchar(512) NOT NULL UNIQUE,   -- unique across the global library and every System's Bundles
  system_id   uuid,                            -- the home System; NULL = a global Bundle
  category    varchar(32),
  description text NOT NULL DEFAULT '',
  status      varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deprecated')),
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  search_tsv  tsvector
);
CREATE INDEX IF NOT EXISTS ix_bundle_system ON contour_bundle (system_id);
CREATE INDEX IF NOT EXISTS ix_bundle_tsv ON contour_bundle USING gin (search_tsv);

ALTER TABLE contour_requirement DROP CONSTRAINT IF EXISTS contour_requirement_name_key;
ALTER TABLE contour_guardrail   DROP CONSTRAINT IF EXISTS contour_guardrail_name_key;
ALTER TABLE contour_requirement
  ADD COLUMN IF NOT EXISTS system_id uuid,
  ADD COLUMN IF NOT EXISTS bundle_id uuid REFERENCES contour_bundle(id),
  ADD COLUMN IF NOT EXISTS category  varchar(32),
  ADD COLUMN IF NOT EXISTS status    varchar(16) NOT NULL DEFAULT 'active';
ALTER TABLE contour_guardrail
  ADD COLUMN IF NOT EXISTS system_id uuid,
  ADD COLUMN IF NOT EXISTS bundle_id uuid REFERENCES contour_bundle(id),
  ADD COLUMN IF NOT EXISTS category  varchar(32),
  ADD COLUMN IF NOT EXISTS status    varchar(16) NOT NULL DEFAULT 'active';
CREATE UNIQUE INDEX IF NOT EXISTS uq_requirement_system_name ON contour_requirement (system_id, name) WHERE system_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_requirement_bundle_name ON contour_requirement (bundle_id, name) WHERE bundle_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_guardrail_system_name   ON contour_guardrail (system_id, name) WHERE system_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_guardrail_bundle_name   ON contour_guardrail (bundle_id, name) WHERE bundle_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_requirement_name ON contour_requirement (name);
CREATE INDEX IF NOT EXISTS ix_guardrail_name   ON contour_guardrail (name);

-- A System Bundle's members are its System's own definitions (a global Bundle's members are the
-- definitions whose bundle_id it is, and need no row here).
CREATE TABLE IF NOT EXISTS contour_bundle_member (
  bundle_id     uuid NOT NULL REFERENCES contour_bundle(id) ON DELETE CASCADE,
  kind          varchar(16) NOT NULL CHECK (kind IN ('Requirement', 'Guardrail')),
  definition_id uuid NOT NULL,
  PRIMARY KEY (bundle_id, kind, definition_id)
);
CREATE INDEX IF NOT EXISTS ix_bundle_member_def ON contour_bundle_member (kind, definition_id);

-- Bundles including Bundles. Acyclic (checked on every write).
CREATE TABLE IF NOT EXISTS contour_bundle_include (
  bundle_id          uuid NOT NULL REFERENCES contour_bundle(id) ON DELETE CASCADE,
  included_bundle_id uuid NOT NULL REFERENCES contour_bundle(id),
  PRIMARY KEY (bundle_id, included_bundle_id)
);
CREATE INDEX IF NOT EXISTS ix_bundle_include_inc ON contour_bundle_include (included_bundle_id);

-- A definition version row also keeps what a Bundle holds, and a definition's category and status.
ALTER TABLE contour_definition_version ADD COLUMN IF NOT EXISTS body jsonb;
ALTER TABLE contour_staged_change DROP CONSTRAINT IF EXISTS contour_staged_change_target_kind_check;
ALTER TABLE contour_staged_change ADD CONSTRAINT contour_staged_change_target_kind_check
  CHECK (target_kind IN ('Element', 'Requirement', 'Guardrail', 'Bundle'));
`;

// One-time backfill to the self-describing version rows above, for history written before them.
// Before, a row at version N held the body of N but the change note, author and time of the write
// that produced N+1 (it was written when N was superseded), and the current version had no row.
// This moves each note/author/time onto the version that write created — exact, not inferred — and
// appends the missing current-version row from the live state. Name, type, System and
// relationships of past versions were never recorded and stay null. Run once, inside migrate()'s
// transaction, guarded by contour_schema_migration.
export const PROVENANCE_BACKFILL_ID = "version-provenance-v1";
export const PROVENANCE_BACKFILL_SQL = `
CREATE TEMP TABLE _ev ON COMMIT DROP AS
  SELECT element_id, version, change_note, changed_by, created_at FROM contour_element_version;
UPDATE contour_element_version v SET
  change_note = p.change_note, changed_by = p.changed_by, authored_at = p.created_at
FROM _ev p WHERE p.element_id = v.element_id AND p.version = v.version - 1;
UPDATE contour_element_version v SET
  change_note = NULL, changed_by = NULL,
  authored_at = CASE WHEN v.version = 1 THEN (SELECT e.created_at FROM contour_element e WHERE e.id = v.element_id) END
WHERE NOT EXISTS (SELECT 1 FROM _ev p WHERE p.element_id = v.element_id AND p.version = v.version - 1);
INSERT INTO contour_element_version
  (element_id, version, body, change_note, changed_by, created_at, authored_at,
   name, element_type, system_id, relationships, deleted)
SELECT e.id, e.version, r.body, p.change_note, p.changed_by, now(), e.updated_at,
       e.name, e.element_type, e.system_id,
       COALESCE((SELECT jsonb_agg(jsonb_build_object('verb', x.verb, 'toElementId', x.to_element_id)
                                  ORDER BY x.verb, x.to_element_id)
                 FROM contour_relationship x WHERE x.from_element_id = e.id), '[]'::jsonb),
       false
FROM contour_element e
JOIN contour_record r ON r.element_id = e.id
LEFT JOIN _ev p ON p.element_id = e.id AND p.version = e.version - 1
ON CONFLICT (element_id, version) DO NOTHING;

CREATE TEMP TABLE _dv ON COMMIT DROP AS
  SELECT definition_id, version, change_note, created_at FROM contour_definition_version;
UPDATE contour_definition_version v SET change_note = p.change_note, authored_at = p.created_at
FROM _dv p WHERE p.definition_id = v.definition_id AND p.version = v.version - 1;
UPDATE contour_definition_version v SET
  change_note = NULL,
  authored_at = CASE WHEN v.version = 1 THEN COALESCE(
    (SELECT d.created_at FROM contour_requirement d WHERE d.id = v.definition_id AND v.kind = 'Requirement'),
    (SELECT d.created_at FROM contour_guardrail d WHERE d.id = v.definition_id AND v.kind = 'Guardrail')) END
WHERE NOT EXISTS (SELECT 1 FROM _dv p WHERE p.definition_id = v.definition_id AND p.version = v.version - 1);
INSERT INTO contour_definition_version
  (definition_id, kind, version, description, change_note, created_at, authored_at, name, deleted)
SELECT d.id, d.kind, d.version, d.description, p.change_note, now(), d.updated_at, d.name, false
FROM (SELECT id, 'Requirement' AS kind, version, description, name, updated_at FROM contour_requirement
      UNION ALL
      SELECT id, 'Guardrail', version, description, name, updated_at FROM contour_guardrail) d
LEFT JOIN _dv p ON p.definition_id = d.id AND p.version = d.version - 1
ON CONFLICT (definition_id, version) DO NOTHING;
`;
