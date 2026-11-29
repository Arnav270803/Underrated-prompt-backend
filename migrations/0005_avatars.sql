-- Creators' own pictures (docs/ARCHITECTURE.md §4.8).
--   avatar       the picture they chose, as the name of its file ("k7Qp2xRm4T.webp"). Null: none (the site draws a mark)
--   avatar_live  the one the public files show: set by the publisher once the picture itself is out
--   avatar_at    when they last changed it
--
-- Additive and instant: nullable columns without defaults (no table rewrite). The code from before this migration
-- keeps working while a deploy is in progress, and ignores them.
ALTER TABLE users
  ADD COLUMN avatar text CHECK (avatar ~ '^[0-9A-Za-z]{10}\.(webp|jpg)$'),
  ADD COLUMN avatar_live text CHECK (avatar_live ~ '^[0-9A-Za-z]{10}\.(webp|jpg)$'),
  ADD COLUMN avatar_at timestamptz;
