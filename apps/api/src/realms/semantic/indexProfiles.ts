import type { WorldSearchSettings } from '@kuroko/contracts/worldSearchSettings';
import type { Database } from 'bun:sqlite';

export type IndexedModel = WorldSearchSettings & { profile: string; dimensions: number };
type Row = Omit<IndexedModel, 'enabled'>;

export function createWorldIndexProfiles(db: Database) {
  const list = db.query<Row, [number]>(`
    SELECT profile, provider, model, key_id AS keyId, min_score AS minScore, dimensions
    FROM world_search_profiles WHERE user_id = ?
  `);
  const selection = db.query<{ profile: string }, [number, string]>('SELECT profile FROM world_search_selection WHERE user_id = ? AND realm_id = ?');
  const revisions = db.query<{ profile: string; revision: number | null }, [number, string]>(`
    SELECT profile, revision FROM world_search_index WHERE user_id = ? AND realm_id = ? ORDER BY profile
  `);
  const save = db.query(`
    INSERT INTO world_search_profiles (user_id, profile, provider, model, key_id, min_score, dimensions) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id, profile) DO UPDATE SET key_id = excluded.key_id, min_score = excluded.min_score
  `);
  const select = db.query(`
    INSERT INTO world_search_selection (realm_id, user_id, profile) VALUES (?, ?, ?)
    ON CONFLICT (realm_id) DO UPDATE SET profile = excluded.profile
  `);
  function remember(userId: number, { profile, provider, model, keyId, minScore, dimensions }: IndexedModel) {
    save.run(userId, profile, provider, model, keyId, minScore, dimensions);
  }
  const apply = db.transaction((userId: number, realmId: string, settings: IndexedModel) => {
    remember(userId, settings);
    select.run(realmId, userId, settings.profile);
  });
  const remove = db.query('DELETE FROM world_search_index WHERE user_id = ? AND realm_id = ? AND profile = ?');
  const unpublish = db.query('UPDATE world_search_index SET revision = NULL, lease = NULL WHERE user_id = ? AND realm_id = ? AND profile = ?');
  const clear = db.query('DELETE FROM world_search_selection WHERE user_id = ? AND realm_id = ?');
  return {
    list: (userId: number): IndexedModel[] => list.all(userId).map((row) => ({ ...row, enabled: true })),
    selected: (userId: number, realmId: string) => selection.get(userId, realmId)?.profile,
    revisions: (userId: number, realmId: string) => revisions.all(userId, realmId),
    remember,
    apply: apply.immediate,
    clear: (userId: number, realmId: string) => { clear.run(userId, realmId); },
    unpublish: (userId: number, realmId: string, profile: string) => Boolean(unpublish.run(userId, realmId, profile).changes),
    remove: (userId: number, realmId: string, profile: string) => remove.run(userId, realmId, profile),
  };
}
