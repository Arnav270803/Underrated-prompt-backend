-- Example images for skills as well as prompts, up to 4 each, and skills that creators share (docs/ARCHITECTURE.md §4.10
-- and §4.11).
--
--   skill_images    a skill's images: what prompt_images (0001, 0002) is for a prompt
--   source_hash     the file an image was made from, for those that came from the command line (npm run images): the same
--                   file is never added to the same item twice. Null: it came through the site
--   reject_reason   why a skill wasn't approved, as for prompts
--
-- Additive and instant: a new table, an index on what is waiting, and nullable columns without defaults (no table
-- rewrite). No row changes. The code from before this migration keeps working while a deploy is in progress, and ignores
-- them.

CREATE TABLE skill_images (
  id text PRIMARY KEY,
  skill_id text NOT NULL REFERENCES skills (id) ON DELETE CASCADE,
  position smallint NOT NULL,
  role text NOT NULL CHECK (role IN ('result', 'input')),
  alt text NOT NULL DEFAULT '',
  format text NOT NULL DEFAULT 'webp' CHECK (format IN ('webp', 'jpeg')),
  width integer NOT NULL,
  height integer NOT NULL,
  thumb_width integer NOT NULL,
  thumb_height integer NOT NULL,
  full_key text NOT NULL,                   -- private bucket
  thumb_key text NOT NULL,
  full_bytes integer NOT NULL,
  thumb_bytes integer NOT NULL,
  source_hash text,
  published_at timestamptz,                 -- copied to the public bucket
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX skill_images_skill ON skill_images (skill_id, position);

ALTER TABLE prompt_images ADD COLUMN source_hash text;

ALTER TABLE skills ADD COLUMN reject_reason text;
-- The review queue. (An edit sends a skill back to it, and sets updated_at.)
CREATE INDEX skills_pending ON skills (updated_at) WHERE status = 'pending';
