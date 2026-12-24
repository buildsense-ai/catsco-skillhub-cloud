-- Existing operator grants retain their exact scope. A self-service grant
-- authorizes mounted immutable versions, never the entire backup history.
ALTER TABLE private_summary_grants
  ADD COLUMN IF NOT EXISTS setting_id uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS owner_uid text,
  ADD COLUMN IF NOT EXISTS scope_ticket text,
  ADD COLUMN IF NOT EXISTS mounted_ids text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS scope_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS refresh_at timestamptz;

CREATE INDEX IF NOT EXISTS summary_grants_refresh_idx
  ON private_summary_grants (authority,refresh_at) WHERE owner_uid IS NOT NULL;
