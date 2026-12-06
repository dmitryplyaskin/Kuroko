import type { Database } from 'bun:sqlite';
import type { PresetWriteResult } from '../http/presetRouter';

type PresetTable = 'connection_presets' | 'instruction_presets' | 'tool_presets' | 'world_search_presets';

export function preparePresetRemoval(db: Database, table: PresetTable) {
  const remove = db.query(`DELETE FROM ${table} WHERE user_id = ? AND id = ? AND revision = ?`);
  const exists = db.query(`SELECT 1 FROM ${table} WHERE user_id = ? AND id = ?`);
  return db.transaction((userId: number, id: string, revision: number): PresetWriteResult => {
    if (remove.run(userId, id, revision).changes) return 'saved';
    return exists.get(userId, id) ? 'conflict' : 'missing-preset';
  }).immediate;
}
