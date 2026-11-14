-- Underrated Prompts: initial schema.
-- Needs the pg_trgm extension (created by migrations/bootstrap.sql on RDS, automatically in local dev).

------------------------------------------------------------------ content

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cognito_sub text NOT NULL UNIQUE,
  email text NOT NULL,                      -- private, never published
  handle text NOT NULL,                     -- stored lowercase
  display_name text NOT NULL,
  bio text NOT NULL DEFAULT '',
  links text[] NOT NULL DEFAULT '{}',
  handle_changed_at timestamptz,
  banned_at timestamptz,
  ban_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_handle_key ON users (handle);

CREATE TABLE prompts (
  id text PRIMARY KEY,                      -- 10 random letters/digits, also the URL ID
  author_id uuid NOT NULL REFERENCES users (id),
  status text NOT NULL CHECK (status IN ('pending', 'published', 'rejected', 'removed')),
  title text NOT NULL,
  slug text NOT NULL,
  type text NOT NULL,
  what_it_does text NOT NULL,
  body text NOT NULL,
  variables text[] NOT NULL DEFAULT '{}',
  tools text[] NOT NULL DEFAULT '{}',
  tags text[] NOT NULL DEFAULT '{}',
  video_url text,
  sample_output text,
  tips text,
  settings text,
  content_hash text NOT NULL,               -- sha256 of the normalized prompt text
  reject_reason text,
  removed_by text CHECK (removed_by IN ('author', 'admin')),
  removed_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  submitted_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  -- Set by the publisher once the prompt's images and page are out; only live prompts appear in lists.
  live_at timestamptz,
  removed_at timestamptz
);
-- The same prompt text can't be waiting or live twice.
CREATE UNIQUE INDEX prompts_content_hash_live ON prompts (content_hash) WHERE status IN ('pending', 'published');
CREATE INDEX prompts_published ON prompts (published_at DESC) WHERE status = 'published';
CREATE INDEX prompts_pending ON prompts (submitted_at) WHERE status = 'pending';
CREATE INDEX prompts_author ON prompts (author_id, created_at DESC);
-- Originality check in the review queue: trigram similarity against published prompts.
CREATE INDEX prompts_body_trgm ON prompts USING gin (body gin_trgm_ops) WHERE status = 'published';

-- Upload slots handed to a creator, so a prompt can only use its own author's files.
CREATE TABLE uploads (
  id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id),
  full_key text NOT NULL,
  thumb_key text NOT NULL,
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'attached', 'deleted')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX uploads_user ON uploads (user_id, created_at DESC);
CREATE INDEX uploads_unattached ON uploads (created_at) WHERE status = 'issued';

CREATE TABLE prompt_images (
  id text PRIMARY KEY,
  prompt_id text NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
  position smallint NOT NULL,
  role text NOT NULL CHECK (role IN ('result', 'input')),
  alt text NOT NULL DEFAULT '',
  width integer NOT NULL,
  height integer NOT NULL,
  thumb_width integer NOT NULL,
  thumb_height integer NOT NULL,
  full_key text NOT NULL,                   -- private bucket
  thumb_key text NOT NULL,
  full_bytes integer NOT NULL,
  thumb_bytes integer NOT NULL,
  published_at timestamptz,                 -- copied to the public bucket
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX prompt_images_prompt ON prompt_images (prompt_id, position);

------------------------------------------------------------------ engagement

-- One row per browser ever seen. `counted` is false for bots and for browsers over the per-IP limit.
CREATE TABLE visitors (
  id uuid PRIMARY KEY,
  first_seen timestamptz NOT NULL,
  counted boolean NOT NULL DEFAULT false
);

-- Last heartbeat per browser. Throwaway data, so it skips the write-ahead log.
CREATE UNLOGGED TABLE presence (
  visitor_id uuid PRIMARY KEY,
  last_seen timestamptz NOT NULL
);
CREATE INDEX presence_last_seen ON presence (last_seen);

-- One like per prompt per browser (the primary key makes double likes impossible).
-- `counted` is false when the like was over the per-IP limits: saved, but not counted.
CREATE TABLE likes (
  prompt_id text NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
  visitor_id uuid NOT NULL,
  counted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (prompt_id, visitor_id)
);
CREATE INDEX likes_visitor ON likes (visitor_id);

-- Every like, unlike, copy, view and new visitor adds a row here; the publisher adds them up once a
-- minute. Nothing waits on a busy counter row, however popular a prompt gets.
CREATE TABLE tallies (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  prompt_id text,                           -- null for site-level tallies (new visitor)
  kind text NOT NULL CHECK (kind IN ('like', 'copy', 'view', 'visitor')),
  delta smallint NOT NULL,
  created_at timestamptz NOT NULL
);

-- "This browser already viewed / copied this prompt today." Emptied daily.
CREATE UNLOGGED TABLE seen_today (
  day date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('view', 'copy')),
  visitor_id uuid NOT NULL,
  prompt_id text NOT NULL,
  PRIMARY KEY (day, kind, visitor_id, prompt_id)
);

CREATE TABLE prompt_stats (
  prompt_id text PRIMARY KEY REFERENCES prompts (id) ON DELETE CASCADE,
  likes integer NOT NULL DEFAULT 0,
  copies integer NOT NULL DEFAULT 0,
  views integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Per hour (kept 8 days) and per day, for the Trending windows.
CREATE TABLE prompt_stats_hourly (
  prompt_id text NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
  hour timestamptz NOT NULL,
  likes integer NOT NULL DEFAULT 0,
  copies integer NOT NULL DEFAULT 0,
  views integer NOT NULL DEFAULT 0,
  PRIMARY KEY (prompt_id, hour)
);
CREATE INDEX prompt_stats_hourly_hour ON prompt_stats_hourly (hour);

CREATE TABLE prompt_stats_daily (
  prompt_id text NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
  day date NOT NULL,
  likes integer NOT NULL DEFAULT 0,
  copies integer NOT NULL DEFAULT 0,
  views integer NOT NULL DEFAULT 0,
  PRIMARY KEY (prompt_id, day)
);
CREATE INDEX prompt_stats_daily_day ON prompt_stats_daily (day);

CREATE TABLE site_stats (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  visitors bigint NOT NULL DEFAULT 0,
  live integer NOT NULL DEFAULT 0,
  heartbeat_seconds integer NOT NULL DEFAULT 60,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO site_stats (id) VALUES (1);

-- Short-lived counters behind the rate limits. Keys include their time window.
CREATE UNLOGGED TABLE rate_counters (
  key text PRIMARY KEY,
  count integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX rate_counters_expires ON rate_counters (expires_at);

------------------------------------------------------------------ moderation

CREATE TABLE reports (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  prompt_id text NOT NULL REFERENCES prompts (id) ON DELETE CASCADE,
  visitor_id uuid NOT NULL,
  ip_hash text,
  reason text NOT NULL,
  note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'actioned')),
  created_at timestamptz NOT NULL,
  resolved_at timestamptz,
  UNIQUE (prompt_id, visitor_id)
);
CREATE INDEX reports_open ON reports (created_at) WHERE status = 'open';

CREATE TABLE admin_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_sub text NOT NULL,
  action text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL
);
CREATE INDEX admin_log_created ON admin_log (created_at DESC);

------------------------------------------------------------------ publishing

-- Content changes waiting for the publisher: a prompt approved or removed, a creator renamed.
CREATE TABLE outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('publish', 'unpublish', 'author')),
  ref text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Every public file with a hash of its content, so unchanged files are never rewritten.
CREATE TABLE published_files (
  key text PRIMARY KEY,
  hash text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The "More like this" list per prompt.
CREATE TABLE prompt_related (
  prompt_id text PRIMARY KEY REFERENCES prompts (id) ON DELETE CASCADE,
  related_ids text[] NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The publisher's bookmarks: last ranking run, hourly/daily/weekly jobs, the run lease.
CREATE TABLE app_state (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
