import type { WorldSearchSettings, WorldSearchPreset } from '@kuroko/contracts/worldSearchSettings';
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { ProviderKeyStore } from '../../connection/providerKeyStore';
import type { PresetWriteResult } from '../../http/presetRouter';
import { preparePresetRemoval } from '../../storage/removePreset';

type Row = Omit<WorldSearchPreset, 'enabled'> & { enabled: 0 | 1 };
type PresetWrite = WorldSearchSettings & ({ name: string } | { id: string; revision: number });
const fields = 'id, name, enabled, provider, model, key_id AS keyId, min_score AS minScore, dimensions, revision';

function read({ id, name, enabled, provider, model, keyId, minScore, dimensions, revision }: Row): WorldSearchPreset {
  return { id, name, enabled: Boolean(enabled), provider, model, keyId, minScore, dimensions, revision };
}

export function createWorldSearchSettingsStore(db: Database, keys: Pick<ProviderKeyStore, 'has'>) {
  const list = db.query<Row & { active: number }, [number]>(`
    SELECT ${fields}, active FROM world_search_presets WHERE user_id = ? ORDER BY name, id
  `);
  const find = db.query<Row, [number, string]>(`SELECT ${fields} FROM world_search_presets WHERE user_id = ? AND id = ?`);
  const active = db.query<Row, [number]>(`SELECT ${fields} FROM world_search_presets WHERE user_id = ? AND active = 1`);
  const findByName = db.query('SELECT 1 FROM world_search_presets WHERE user_id = ? AND name = ?');
  const deactivate = db.query('UPDATE world_search_presets SET active = 0 WHERE user_id = ? AND active = 1');
  const activate = db.query('UPDATE world_search_presets SET active = 1 WHERE user_id = ? AND id = ?');
  const insert = db.query(`
    INSERT INTO world_search_presets (id, user_id, name, enabled, provider, model, key_id, min_score, dimensions, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const update = db.query(`
    UPDATE world_search_presets SET enabled = ?, provider = ?, model = ?, key_id = ?, min_score = ?, dimensions = ?,
      active = 1, revision = revision + 1 WHERE user_id = ? AND id = ?
  `);
  const rename = db.query('UPDATE OR IGNORE world_search_presets SET name = ?1, revision = revision + (name <> ?1) WHERE user_id = ?2 AND id = ?3');
  const remove = preparePresetRemoval(db, 'world_search_presets');
  const nameTaken = (userId: number, name: string) => Boolean(findByName.get(userId, name));

  const save = db.transaction((userId: number, input: PresetWrite, dimensions: number | null): PresetWriteResult | 'missing-key' => {
    if ('id' in input) {
      const current = find.get(userId, input.id);
      if (!current) return 'missing-preset';
      if (current.revision !== input.revision) return 'conflict';
    } else if (nameTaken(userId, input.name)) return 'duplicate';

    const { enabled, provider, model, keyId, minScore } = input;
    if (keyId !== null && !keys.has(userId, 'openrouter', keyId)) return 'missing-key';
    deactivate.run(userId);
    if ('id' in input) update.run(Number(enabled), provider, model, keyId, minScore, dimensions, userId, input.id);
    else insert.run(randomUUID(), userId, input.name, Number(enabled), provider, model, keyId, minScore, dimensions, 1);
    return 'saved';
  });
  const applyPreset = db.transaction((userId: number, id: string) => {
    if (!find.get(userId, id)) return false;
    deactivate.run(userId);
    activate.run(userId, id);
    return true;
  });
  const renamePreset = db.transaction((userId: number, id: string, name: string): PresetWriteResult => {
    if (!find.get(userId, id)) return 'missing-preset';
    return rename.run(name, userId, id).changes ? 'saved' : 'duplicate';
  });
  const copyPreset = db.transaction((userId: number, id: string, name: string): PresetWriteResult => {
    const source = find.get(userId, id);
    if (!source) return 'missing-preset';
    if (nameTaken(userId, name)) return 'duplicate';
    insert.run(randomUUID(), userId, name, source.enabled, source.provider, source.model, source.keyId, source.minScore, source.dimensions, 0);
    return 'saved';
  });

  return {
    read(userId: number) {
      const rows = list.all(userId);
      return { activePresetId: rows.find(({ active }) => active)?.id ?? null, presets: rows.map(read) };
    },
    get(userId: number, id?: string) {
      const row = id === undefined ? active.get(userId) : find.get(userId, id);
      return row ? read(row) : null;
    },
    nameTaken,
    save: save.immediate,
    applyPreset: applyPreset.immediate,
    renamePreset: renamePreset.immediate,
    copyPreset: copyPreset.immediate,
    removePreset: remove,
  };
}
