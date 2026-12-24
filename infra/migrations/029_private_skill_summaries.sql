-- An ops-recorded owner opt-in, not implied by inventory visibility or backup.
-- Revoke by deleting the grant (including cached results and in-flight leases).
CREATE TABLE IF NOT EXISTS private_summary_grants (
  authority text NOT NULL,
  owner_bot_id text NOT NULL,
  approval_ref text NOT NULL CHECK (length(trim(approval_ref)) BETWEEN 1 AND 160),
  approved_hashes text[] DEFAULT '{}' NOT NULL,
  include_future boolean NOT NULL DEFAULT false,
  allow_body boolean NOT NULL DEFAULT false,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (authority, owner_bot_id)
);

CREATE TABLE IF NOT EXISTS private_skill_summaries (
  authority text NOT NULL,
  owner_bot_id text NOT NULL,
  content_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'retry', 'ready', 'held')),
  lease_id uuid,
  attempts integer NOT NULL DEFAULT 1,
  due_at timestamptz NOT NULL,
  summary text,
  PRIMARY KEY (authority, owner_bot_id, content_hash),
  FOREIGN KEY (authority, owner_bot_id) REFERENCES private_summary_grants ON DELETE CASCADE,
  CHECK ((status = 'ready') = (summary IS NOT NULL)),
  CHECK (length(summary) BETWEEN 8 AND 48)
);
