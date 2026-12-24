import { randomUUID } from 'node:crypto';

// A snapshot grant only processes pinned hashes. Full ongoing enrollment
// separately authorizes the latest backup of each Skill and subsequent versions.
// Scope reuse by issuer AND Bot. Only a worker may start work; list reads never enqueue.
export function createPrivateSummaryStore({ query, tx }) {
  function state(row, owner) {
    return {
      enabled: Boolean(row && row.owner_uid === owner),
      legacy: Boolean(row && !row.owner_uid),
      revision: row?.setting_id ?? 'off'
    };
  }
  return {
    async summarySetting(authority, bot, owner) {
      const result = await query(`SELECT owner_uid,setting_id FROM private_summary_grants
        WHERE authority=$1 AND owner_bot_id=$2`, [authority, bot]);
      return state(result.rows[0], owner);
    },

    async setSummarySetting(authority, bot, owner, revision, ticket) {
      return tx(async client => {
        const key = [authority, bot];
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [JSON.stringify(key)]);
        const current = await client.query(`SELECT owner_uid,setting_id FROM private_summary_grants
          WHERE authority=$1 AND owner_bot_id=$2 FOR UPDATE`, key);
        const before = state(current.rows[0], owner);
        if (before.revision !== revision) return null;
        if (before.enabled && ticket) return before;
        // Never widen an existing grant in place. Revocation also cancels leases.
        await client.query('DELETE FROM private_summary_grants WHERE authority=$1 AND owner_bot_id=$2', key);
        if (!ticket) return state(null, owner);
        const result = await client.query(`INSERT INTO private_summary_grants
            (authority,owner_bot_id,approval_ref,owner_uid,scope_ticket,refresh_at)
          VALUES ($1,$2,$3,$4,$5,now()) RETURNING setting_id,owner_uid`,
          [...key, 'owner:'+owner+':'+randomUUID(), owner, ticket]);
        return state(result.rows[0], owner);
      });
    },

    async takeSummaryRefresh(authority, bots) {
      const result = await query(`UPDATE private_summary_grants SET refresh_at=now()+interval '45 seconds'
        WHERE setting_id IN (SELECT setting_id FROM private_summary_grants
          WHERE authority=$1 AND owner_uid IS NOT NULL AND refresh_at<=now()
            AND ($2::text[] IS NULL OR owner_bot_id=ANY($2))
          ORDER BY refresh_at LIMIT 8 FOR UPDATE SKIP LOCKED)
        RETURNING setting_id,owner_uid,owner_bot_id,scope_ticket`, [authority, bots]);
      return result.rows;
    },

    async updateSummaryScope(setting, references) {
      if (references === null) {
        await query('DELETE FROM private_summary_grants WHERE setting_id=$1 AND owner_uid IS NOT NULL', [setting]);
        return;
      }
      await query(`UPDATE private_summary_grants g SET scope_checked_at=now(),
          mounted_ids=ARRAY(SELECT v.id FROM jsonb_to_recordset($2::jsonb)
            AS r("skillId" text,version text,"contentHash" text)
            JOIN private_skills s ON s.skill_id=r."skillId"
            JOIN private_skill_versions v ON v.private_skill_id=s.id AND v.version=r.version
              AND v.content_hash=r."contentHash" AND v.status='active'
            WHERE s.authority=g.authority AND s.owner_bot_id=g.owner_bot_id)
        WHERE setting_id=$1 AND owner_uid IS NOT NULL`, [setting, JSON.stringify(references)]);
    },

    async claimPrivateSummary(authority, bots) {
      const lease = randomUUID();
      const result = await query(`
        WITH candidates AS (
          SELECT DISTINCT ON (s.id) s.authority, s.owner_bot_id, s.skill_id, v.id,
                 v.content_hash, v.version, v.created_at, g.allow_body, g.scope_ticket, g.owner_uid, g.setting_id
          FROM private_summary_grants g
          JOIN private_skills s USING (authority, owner_bot_id)
          JOIN private_skill_versions v ON v.private_skill_id=s.id AND v.status='active'
          WHERE g.authority=$1 AND ($2::text[] IS NULL OR g.owner_bot_id=ANY($2))
            AND ((g.owner_uid IS NULL AND (g.include_future OR v.content_hash=ANY(g.approved_hashes)))
              OR (g.owner_uid IS NOT NULL AND v.id=ANY(g.mounted_ids)
                AND g.scope_checked_at>now()-interval '2 minutes'))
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

    async cancelSummaryLease(job) {
      await query("DELETE FROM private_skill_summaries WHERE lease_id=$1", [job.lease_id]);
    },

    async summaryLeaseValid(job) {
      const result = await query(`SELECT 1 FROM private_skill_summaries
          JOIN private_summary_grants USING (authority, owner_bot_id)
          WHERE lease_id=$1 AND due_at>now() AND allow_body=$2
            AND ((owner_uid IS NULL AND (include_future OR content_hash=ANY(approved_hashes)))
              OR (owner_uid IS NOT NULL AND $3=ANY(mounted_ids)
                AND scope_checked_at>now()-interval '2 minutes'))`, [job.lease_id, job.allow_body, job.id]);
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
