-- Prompts and skills that were deleted for good, by whoever posted them or by an admin (docs/ARCHITECTURE.md §4.12).
--
-- Deleting one takes its row with everything that hangs on it: likes, counters, images, reports, "More like this". What is
-- left is one line here, without anything it said:
--   id           nothing gets this ID again (old links and counters go by it)
--   import_key   what the import script knew it by, if it made it: an import doesn't bring it back
--
-- Additive and instant: a new table, empty, and no row changes. The code from before this migration keeps working while a
-- deploy is in progress, and ignores it.

CREATE TABLE deleted_items (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('prompt', 'skill')),
  deleted_by text NOT NULL CHECK (deleted_by IN ('author', 'admin')),
  import_key text,
  deleted_at timestamptz NOT NULL
);
CREATE INDEX deleted_items_import_key ON deleted_items (kind, import_key) WHERE import_key IS NOT NULL;
