-- Visitor sources and returning visitors (one small row per browser per day).
--
-- `visitor_days`: a browser's first ping of an IST calendar day, with the source it reports. The primary key makes it
-- one write per browser per day (ON CONFLICT DO NOTHING); the app also pings once a day per browser. The source is
-- first-touch: the browser keeps it from its first visit (?ref= or the referring site, else 'direct'), so a visitor's
-- source is the one on their earliest row. 'earlier' marks a browser that was already in `visitors` before it had a
-- row here (it came before source tracking existed, so its real source is unknown).
--
-- Returning = a day on which the browser had been seen on an earlier IST day: an earlier row here, or `visitors.first_seen`
-- on an earlier day. `visitors` and the Visitors total are not touched.
--
-- Additive and instant: a new table and an index on it. Code from before this migration never reads it.

CREATE TABLE visitor_days (
  visitor_id uuid NOT NULL,
  day date NOT NULL,
  source text NOT NULL,
  PRIMARY KEY (visitor_id, day)
);
CREATE INDEX visitor_days_day ON visitor_days (day);
