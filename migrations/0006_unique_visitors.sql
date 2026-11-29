-- Unique visitors: every browser counts once, ever (docs/ARCHITECTURE.md §4.6).
--
-- `visitors` already has one row per browser ID: the ID is its primary key, and heartbeats after the first neither add
-- a row nor rewrite it. It stays the only place a visitor's ID and its first visit are stored. What couldn't be trusted
-- was the total: a browser that kept no ID (storage blocked) or lost it (localStorage wiped) got a new one on every load
-- or visit, and each was one more row and one more visitor. Those rows look like any other, so the old total can't be
-- corrected. It starts again:
--   visitors.counted_at          when the browser was added to the total. Null: it isn't in it
--   site_stats.unique_visitors   the total, kept up to date: +1 in the transaction that sets a counted_at
--
-- A browser counted before this is in the new total from the first time it comes back with the same ID, once. An ID
-- nobody comes back with never is. The old total stays in `site_stats.visitors`, as it was; nothing shows it any more.
--
-- Additive and instant: a nullable column, and one with a constant default on a one-row table. The code from before this
-- migration keeps working while a deploy is in progress (and goes on with the old total).

ALTER TABLE visitors
  ADD COLUMN counted_at timestamptz,
  ADD CONSTRAINT visitors_in_total_count CHECK (counted_at IS NULL OR counted);

ALTER TABLE site_stats
  ADD COLUMN unique_visitors bigint NOT NULL DEFAULT 0 CHECK (unique_visitors >= 0);
