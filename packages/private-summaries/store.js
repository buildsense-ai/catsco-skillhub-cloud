import { randomUUID } from 'node:crypto';

// A snapshot grant only processes pinned hashes. Full ongoing enrollment
// separately authorizes the latest backup of each Skill and subsequent versions.
// Scope reuse by issuer AND Bot. Only a worker may start work; list reads never enqueue.
export function createPrivateSummaryStore({ query }) {
  return {
    async claimPrivateSummary(authority, bots) {
      const lease = randomUUID();
      const result = await query(`
        WITH candidates AS (
          SELECT DISTINCT ON (s.id) s.authority, s.owner_bot_id, s.skill_id, v.id,
                 v.content_hash, v.version, v.created_at, g.allow_body
          FROM private_summary_grants g
          JOIN private_skills s USING (authority, owner_bot_id)
          JOIN private_skill_versions v ON v.private_skill_id=s.id AND v.status='active'
          WHERE g.authority=$1 AND ($2::text[] IS NULL OR g.owner_bot_id=ANY($2))
            AND (g.include_future OR v.content_hash=ANY(g.approved_hashes))
          ORDER BY s.id, coalesce(v.activated_at,v.created_at) DESC, v.created_at DESC, v.id DESC
        ), next_job AS (
          SELECT c.* FROM candidates c
          LEFT JOIN private_skill_summaries q USING (authority,owner_bot_id,content_hash)
          WHERE q.status IS NULL OR
            (q.status IN ('retry','running') AND q.due_at <= now() AND q.attempts < 3)
          ORDER BY c.created_at DESC, c.id LIMIT 1
        ), claimed AS (
          INSERT INTO private_skill_summaries AS q
            (authority,owner_bot_id,content_hash,status,lease_id,due_at)
          SELECT authority,owner_bot_id,content_hash,'running',$3,now()+interval '3 minutes' FROM next_job
          ON CONFLICT (authority,owner_bot_id,content_hash) DO UPDATE
            SET lease_id=$3, status='running', attempts=q.attempts+1, due_at=excluded.due_at
            WHERE q.status IN ('retry','running') AND q.due_at <= now() AND q.attempts < 3
          RETURNING lease_id
        )
        SELECT n.*, c.lease_id FROM next_job n CROSS JOIN claimed c`, [authority, bots, lease]);
      return result.rows[0];
    },

    async summaryLeaseValid(job) {
      const result = await query(`SELECT 1 FROM private_skill_summaries
          JOIN private_summary_grants USING (authority, owner_bot_id)
          WHERE lease_id=$1 AND due_at>now() AND allow_body=$2
            AND (include_future OR content_hash=ANY(approved_hashes))`, [job.lease_id, job.allow_body]);
      return result.rowCount === 1;
    },

    async finishPrivateSummary(job, summary, retry = false) {
      return query(`UPDATE private_skill_summaries SET summary=$2, lease_id=NULL,
        status=CASE WHEN $2::text IS NOT NULL THEN 'ready'
                    WHEN $3 AND attempts < 3 THEN 'retry' ELSE 'held' END,
        due_at=now()+attempts*interval '1 minute'
        WHERE lease_id=$1 AND due_at>now() AND status='running'`, [job.lease_id, summary, retry]);
    }
  };
}
