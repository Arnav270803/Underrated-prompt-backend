-- One-time setup on RDS, run as the master user. The deploy script runs it through the migrate Lambda;
-- it is safe to run again. Not picked up by the migration runner (its name doesn't start with a number).
--
-- Creates the two login roles the Lambdas use. Both sign in with short-lived IAM tokens, so no
-- database password exists anywhere in the app:
--   migrator: owns the tables, runs migrations
--   app:      reads and writes data, nothing else
-- Table access for `app` is granted by the migrator itself after each migration (src/db/migrate.ts), because
-- on PostgreSQL 16+ the master user can't set default privileges on the migrator's behalf.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'migrator') THEN
    CREATE ROLE migrator WITH LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app') THEN
    CREATE ROLE app WITH LOGIN;
  END IF;
  -- IAM login (RDS only; the role doesn't exist elsewhere).
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'rds_iam') THEN
    GRANT rds_iam TO migrator, app;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO migrator, app', current_database());
END
$$;

GRANT USAGE, CREATE ON SCHEMA public TO migrator;
GRANT USAGE ON SCHEMA public TO app;

-- Guard rails for the app role. The publisher raises statement_timeout for its own session.
ALTER ROLE app SET statement_timeout = '5s';
ALTER ROLE app SET idle_in_transaction_session_timeout = '10s';
ALTER ROLE app SET timezone = 'UTC';
ALTER ROLE migrator SET timezone = 'UTC';
