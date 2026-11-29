import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';

export function createIndexState(db: Database, profile: string, userId: number) {
  const previous = db.query<{ revision: number | null }, [string, number, string]>(`
    SELECT revision FROM world_search_index WHERE profile = ? AND user_id = ? AND realm_id = ?
  `);
  const lease = db.query(`
    INSERT INTO world_search_index (profile, realm_id, user_id, lease) VALUES (?, ?, ?, ?)
    ON CONFLICT (profile, realm_id) DO UPDATE SET lease = excluded.lease
  `);
  const current = db.query(`
    SELECT 1 FROM world_search_index s JOIN realms r ON s.realm_id = r.id AND s.user_id = r.user_id
    WHERE s.profile = ? AND s.user_id = ? AND s.realm_id = ? AND s.lease = ? AND r.revision = ?
  `);
  const mark = db.query(`
    UPDATE world_search_index SET revision = ?, lease = NULL
    WHERE profile = ? AND user_id = ? AND realm_id = ? AND lease = ?
  `);
  const ready = db.query(`
    SELECT 1 FROM world_search_index s JOIN realms r ON s.realm_id = r.id AND s.user_id = r.user_id
    WHERE s.profile = ? AND s.user_id = ? AND s.realm_id = ? AND s.revision = ? AND r.revision = s.revision
  `);
  const release = db.query('UPDATE world_search_index SET lease = NULL WHERE profile = ? AND user_id = ? AND realm_id = ? AND lease = ?');
  const reset = db.query('DELETE FROM world_search_index WHERE profile = ?');
  const start = db.transaction((id: string) => {
    const revision = previous.get(profile, userId, id)?.revision ?? null;
    const token = randomUUID();
    lease.run(profile, id, userId, token);
    return { revision, token };
  });
  const finish = db.transaction((id: string, revision: number, token: string) => {
    if (!current.get(profile, userId, id, token, revision)) return false;
    return Boolean(mark.run(revision, profile, userId, id, token).changes);
  });

  return {
    start: start.immediate,
    current: (id: string, revision: number, token: string) => Boolean(current.get(profile, userId, id, token, revision)),
    finish: finish.immediate,
    release: (id: string, token: string) => release.run(profile, userId, id, token),
    reset: () => reset.run(profile),
    ready: (id: string, revision: number) => Boolean(ready.get(profile, userId, id, revision)),
  };
}
