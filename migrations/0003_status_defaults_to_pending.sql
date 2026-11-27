-- Every submission waits for an admin: a new prompt row is 'pending' unless the code says otherwise
-- (the API already inserts 'pending'; this makes it the database's rule too).
-- Additive and instant (no table rewrite). Existing rows keep their status: published prompts stay
-- published, and nothing goes back to the review queue.
ALTER TABLE prompts ALTER COLUMN status SET DEFAULT 'pending';
