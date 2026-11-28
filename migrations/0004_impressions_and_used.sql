-- Impressions and "used" for every prompt (docs/ARCHITECTURE.md §4.7), each counted once per browser per prompt
-- per UTC day:
--   impressions  its card was at least half on screen for a second
--   used         its page was opened, it was copied, or it was opened in an AI tool (all of them on one day: one use)
--
-- Additive and quick: new columns with constant defaults (no table rewrite) and two new tables. The code from before
-- this migration keeps working while a deploy is in progress. It goes on writing `views`, which nothing reads once
-- the new code is out: a view was "its page was opened", so views became part of `used`.

ALTER TABLE prompt_stats
  ADD COLUMN impressions integer NOT NULL DEFAULT 0,
  ADD COLUMN used integer NOT NULL DEFAULT 0;
ALTER TABLE prompt_stats_hourly
  ADD COLUMN impressions integer NOT NULL DEFAULT 0,
  ADD COLUMN used integer NOT NULL DEFAULT 0;
ALTER TABLE prompt_stats_daily
  ADD COLUMN impressions integer NOT NULL DEFAULT 0,
  ADD COLUMN used integer NOT NULL DEFAULT 0;

-- History. A view was a use, and so was a copy, and each was counted once per browser per prompt per day: the larger
-- of the two is how many used it at the very least. Nobody counted impressions before, so they start at 0.
UPDATE prompt_stats SET used = GREATEST(views, copies) WHERE views > 0 OR copies > 0;
UPDATE prompt_stats_hourly SET used = GREATEST(views, copies) WHERE views > 0 OR copies > 0;
UPDATE prompt_stats_daily SET used = GREATEST(views, copies) WHERE views > 0 OR copies > 0;

-- What each browser has already been counted for today: one row per browser, holding 32-bit hashes of prompt IDs
-- (4 bytes an ID). Emptied daily. Throwaway data, so it skips the write-ahead log. Rows grow during the day; the
-- spare room in each page lets them be rewritten in place.
CREATE UNLOGGED TABLE counted_today (
  day date NOT NULL,
  visitor_id uuid NOT NULL,
  seen integer[] NOT NULL DEFAULT '{}',
  used integer[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (day, visitor_id)
) WITH (fillfactor = 70);

-- Impressions and uses waiting to be counted, a whole batch per row (`tallies` holds one like or copy per row).
-- The publisher adds them up and deletes them once a minute.
CREATE TABLE tally_batches (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('impression', 'used')),
  prompt_ids text[] NOT NULL,
  created_at timestamptz NOT NULL
);
