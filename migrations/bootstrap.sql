-- One-time setup on RDS, run as the master user (see docs/RUNBOOK.md, "First deploy").
-- Not picked up by the migration runner (its name doesn't start with a number).
--
-- Creates the two login roles the Lambdas use. Both sign in with short-lived IAM tokens, so no
-- database password exists anywhere in the app:
--   migrator: owns the tables, runs migrations
--   app:      reads and writes data, nothing else

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE ROLE migrator WITH LOGIN;
CREATE ROLE app WITH LOGIN;
GRANT rds_iam TO migrator, app;

GRANT CONNECT ON DATABASE underrated TO migrator, app;
GRANT USAGE, CREATE ON SCHEMA public TO migrator;
GRANT USAGE ON SCHEMA public TO app;

-- Everything the migrator creates is readable and writable by the app role.
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app;
ALTER DEFAULT PRIVILEGES FOR ROLE migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO app;

-- Guard rails for the app role. The publisher raises statement_timeout for its own session.
ALTER ROLE app SET statement_timeout = '5s';
ALTER ROLE app SET idle_in_transaction_session_timeout = '10s';
ALTER ROLE app SET timezone = 'UTC';
ALTER ROLE migrator SET timezone = 'UTC';
