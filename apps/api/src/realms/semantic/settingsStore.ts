import { defaultWorldSearchSettings, type SavedWorldSearchSettings, type UpdateWorldSearchSettings } from '@kuroko/contracts/worldSearchSettings';
import type { Database } from 'bun:sqlite';
import type { ProviderKeyStore } from '../../connection/providerKeyStore';

type Row = Omit<SavedWorldSearchSettings, 'enabled'> & { enabled: 0 | 1 };
const fields = 'enabled, provider, model, key_id AS keyId, min_score AS minScore, dimensions, revision';

function read(row: Row): SavedWorldSearchSettings {
  return { ...row, enabled: Boolean(row.enabled) };
}

export function createWorldSearchSettingsStore(db: Database, keys: Pick<ProviderKeyStore, 'has'>) {
  const find = db.query<Row, [number]>(`SELECT ${fields} FROM world_search_settings WHERE user_id = ?`);
  const enabled = db.query<Row & { userId: number }, []>(`
    SELECT user_id AS userId, ${fields} FROM world_search_settings
    WHERE enabled = 1 AND dimensions IS NOT NULL AND (provider = 'ollama' OR key_id IS NOT NULL)
    ORDER BY user_id
  `);
  const write = db.query(`
    INSERT INTO world_search_settings (user_id, enabled, provider, model, key_id, min_score, dimensions, revision)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET enabled = excluded.enabled, provider = excluded.provider, model = excluded.model,
      key_id = excluded.key_id, min_score = excluded.min_score, dimensions = excluded.dimensions, revision = excluded.revision
  `);
  const get = (userId: number) => {
    const row = find.get(userId);
    return row ? read(row) : defaultWorldSearchSettings;
  };
  const save = db.transaction((userId: number, settings: UpdateWorldSearchSettings, dimensions: number | null) => {
    if (get(userId).revision !== settings.revision) return 'conflict';
    if (settings.keyId !== null && !keys.has(userId, 'openrouter', settings.keyId)) return 'key';
    write.run(userId, Number(settings.enabled), settings.provider, settings.model, settings.keyId, settings.minScore, dimensions, settings.revision + 1);
    return 'saved';
  });
  return { get, enabled: () => enabled.all().map(({ userId, ...row }) => ({ userId, settings: read(row) })), save: save.immediate };
}
