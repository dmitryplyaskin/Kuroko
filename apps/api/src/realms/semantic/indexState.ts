import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

const leaseLength = 120_000;
export type IndexJob = { realmId: string; userId: number; revision: number | null; lease: string };

export function createIndexState(db: Database, profile: string, userId: number) {
  // The canonical revision is also the durable queue. State rows outlive deleted worlds for index cleanup.
  const pending = db.query<Omit<IndexJob, 'lease'>, [number, string, number]>(`
    SELECT r.id AS realmId, r.user_id AS userId, s.revision AS revision, coalesce(s.retry_at, 0) AS due
    FROM realms r LEFT JOIN world_search_index s ON s.profile = ?2 AND s.realm_id = r.id
    WHERE r.user_id = ?3 AND r.revision IS NOT s.revision AND coalesce(s.retry_at, 0) <= ?1
    UNION ALL
    SELECT s.realm_id, s.user_id, s.revision, s.retry_at FROM world_search_index s
    WHERE s.profile = ?2 AND s.user_id = ?3 AND s.retry_at <= ?1 AND NOT EXISTS (SELECT 1 FROM realms r WHERE r.id = s.realm_id)
    ORDER BY due, realmId LIMIT 1
  `);
  const lease = db.query(`
    INSERT INTO world_search_index (profile, realm_id, user_id, retry_at, lease) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (profile, realm_id) DO UPDATE SET retry_at = excluded.retry_at, lease = excluded.lease
  `);
  const next = db.transaction(() => {
    const now = Date.now();
    const job = pending.get(now, profile, userId);
    if (!job) return;
    const token = randomUUID();
    lease.run(profile, job.realmId, job.userId, now + leaseLength, token);
    return { ...job, lease: token };
  });
  const timing = db.query('UPDATE world_search_index SET retry_at = ? WHERE profile = ? AND realm_id = ? AND lease = ?');
  const release = db.query('UPDATE world_search_index SET lease = NULL, retry_at = ? WHERE profile = ? AND realm_id = ? AND lease = ?');
  const remove = db.query('DELETE FROM world_search_index WHERE profile = ? AND realm_id = ? AND lease = ?');
  const reset = db.query('DELETE FROM world_search_index WHERE profile = ?');
  const mark = db.query(`
    UPDATE world_search_index SET revision = ?1, lease = NULL, retry_at = 0
    WHERE profile = ?2 AND realm_id = ?3 AND lease = ?4
      AND EXISTS (SELECT 1 FROM realms WHERE id = ?3 AND user_id = ?5 AND revision = ?1)
  `);
  const ready = db.query<{ ready: number }, [string, string, number, number]>(`
    SELECT 1 AS ready FROM world_search_index s JOIN realms r ON s.realm_id = r.id AND s.user_id = r.user_id
    WHERE s.profile = ? AND s.realm_id = ? AND s.user_id = ? AND s.revision = ? AND r.revision = s.revision
  `);
  return {
    next: next.immediate,
    renew(job: IndexJob) {
      if (!timing.run(Date.now() + leaseLength, profile, job.realmId, job.lease).changes) throw new Error('World index job expired.');
    },
    finish(job: IndexJob, revision: number) {
      if (!mark.run(revision, profile, job.realmId, job.lease, job.userId).changes) release.run(0, profile, job.realmId, job.lease);
    },
    retry: (job: IndexJob, delay: number) => release.run(Date.now() + delay, profile, job.realmId, job.lease),
    remove: (job: IndexJob) => remove.run(profile, job.realmId, job.lease),
    reset: () => reset.run(profile),
    ready: (realmId: string, userId: number, revision: number) => Boolean(ready.get(profile, realmId, userId, revision)),
  };
}
