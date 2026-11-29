-- Credits, the Admin choice flag and skills (docs/ARCHITECTURE.md §4.9 and §4.10).
--
--   credit_*       who made it and where it is from, when it isn't the poster's own work. All of them are optional.
--                  credit_authors is [{ "name", "url"? }], because there can be several.
--   admin_choice   picked by the admin
--   import_key     what the import script knows it by: the same source never makes two rows
--   import_hash    what it last imported for it, so an unchanged source changes nothing (the admin's edits stay)
--
-- Additive and quick: nullable columns, one with a constant default (no table rewrite), and new tables. The code from
-- before this migration keeps working while a deploy is in progress, and ignores them.

ALTER TABLE prompts
  ADD COLUMN admin_choice boolean NOT NULL DEFAULT false,
  ADD COLUMN credit_authors jsonb CHECK (jsonb_typeof(credit_authors) = 'array'),
  ADD COLUMN credit_source_url text CHECK (credit_source_url ~ '^https?://'),
  ADD COLUMN credit_license text,
  ADD COLUMN credit_license_url text CHECK (credit_license_url ~ '^https?://'),
  ADD COLUMN credit_changes text,
  ADD COLUMN credit_notice text,
  ADD COLUMN import_key text,
  ADD COLUMN import_hash text;
CREATE UNIQUE INDEX prompts_import_key ON prompts (import_key) WHERE import_key IS NOT NULL;
CREATE INDEX prompts_admin_choice ON prompts (published_at DESC) WHERE admin_choice;

-- Instruction packs for AI agents. A table of their own: a skill is installed rather than pasted, and has a name, steps,
-- requirements and caveats where a prompt has a title, tools, blanks and example images.
CREATE TABLE skills (
  id text PRIMARY KEY,                      -- 10 random letters/digits, as a prompt's: both are counted by ID alone
  author_id uuid NOT NULL REFERENCES users (id), -- who posted it (who made it is in the credit)
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'rejected', 'removed')),
  name text NOT NULL,
  slug text NOT NULL,
  type text NOT NULL,                       -- the same categories as prompts
  what_it_does text NOT NULL,
  body text NOT NULL,                       -- its SKILL.md
  install jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(install) = 'array'), -- [{ "label", "command"?, "text"? }]
  requirements text,
  caveats text[] NOT NULL DEFAULT '{}',
  language text,                            -- what it is written in, when that isn't English
  admin_choice boolean NOT NULL DEFAULT false,
  credit_authors jsonb CHECK (jsonb_typeof(credit_authors) = 'array'),
  credit_source_url text CHECK (credit_source_url ~ '^https?://'),
  credit_license text,
  credit_license_url text CHECK (credit_license_url ~ '^https?://'),
  credit_changes text,
  credit_notice text,
  import_key text,
  import_hash text,
  removed_by text CHECK (removed_by IN ('author', 'admin')),
  removed_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  live_at timestamptz,                      -- set by the publisher once its page is out, as for prompts
  removed_at timestamptz
);
CREATE UNIQUE INDEX skills_import_key ON skills (import_key) WHERE import_key IS NOT NULL;
CREATE INDEX skills_published ON skills (published_at DESC) WHERE status = 'published';
CREATE INDEX skills_author ON skills (author_id, created_at DESC);

-- Impressions and uses, counted like a prompt's and added up by the same run (§4.7). All-time sums only.
CREATE TABLE skill_stats (
  skill_id text PRIMARY KEY REFERENCES skills (id) ON DELETE CASCADE,
  impressions integer NOT NULL DEFAULT 0,
  used integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Content changes the publisher hears about: a skill published or changed ('skill'), or taken down ('unskill').
ALTER TABLE outbox DROP CONSTRAINT outbox_kind_check;
ALTER TABLE outbox ADD CONSTRAINT outbox_kind_check
  CHECK (kind IN ('publish', 'unpublish', 'author', 'skill', 'unskill'));
