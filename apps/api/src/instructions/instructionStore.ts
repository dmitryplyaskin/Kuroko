import { readInstructionContent, type InstructionContent, type InstructionDraft, type InstructionPreset,
  type InstructionSettings, type UpdateInstructionPreset } from '@kuroko/contracts/instructions';
import { presetNameLimit, readPresetName, type Preset } from '@kuroko/contracts/presets';
import type { RealmInstructionPreset } from '@kuroko/contracts/realms';
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { PresetWriteResult } from '../http/presetRouter';
import { preparePresetRemoval } from '../storage/removePreset';

type DraftRow = { text: string; worldId: string | null };
type RevisionRow = DraftRow & { revision: number; sectionsJson: string | null };
type PresetRow = RevisionRow & Pick<InstructionPreset, 'id' | 'name'> & { active: number; worldTitle: string | null };

function readDraft({ text, worldId, sectionsJson }: DraftRow & { sectionsJson?: string | null }): InstructionDraft {
  const sections: InstructionContent['sections'] = sectionsJson === null || sectionsJson === undefined
    ? undefined : JSON.parse(sectionsJson);
  return { text, ...(sections && { sections }), ...(worldId ? { worldId } : {}) };
}

function serializeSections({ sections }: InstructionContent) {
  return sections ? JSON.stringify(sections) : null;
}

export function createInstructionStore(db: Database) {
  const list = db.query<PresetRow, [number]>(`
    SELECT id, name, text, world_id AS worldId, active, revision, sections_json AS sectionsJson,
      (SELECT title FROM realms WHERE realms.id = instruction_presets.world_id) AS worldTitle
    FROM instruction_presets WHERE user_id = ? ORDER BY name, id
  `);
  const find = db.query<RevisionRow & Preset, [number, string]>(`
    SELECT id, name, text, world_id AS worldId, revision, sections_json AS sectionsJson FROM instruction_presets WHERE user_id = ? AND id = ?
  `);
  const findActive = db.query<DraftRow & Preset, [number]>(
    'SELECT id, name, text, world_id AS worldId FROM instruction_presets WHERE user_id = ? AND active = 1',
  );
  const findChatPreset = db.query<DraftRow & Preset, [number, string]>(`
    SELECT preset.id, preset.name, preset.text, preset.world_id AS worldId FROM chats
    JOIN instruction_presets AS preset ON preset.id = chats.instruction_preset_id AND preset.user_id = chats.user_id
    WHERE chats.user_id = ? AND chats.id = ?
  `);
  const choices = db.query<Preset, [number]>('SELECT id, name FROM instruction_presets WHERE user_id = ? ORDER BY name, id');
  const findRealmPreset = db.query<Pick<InstructionPreset, 'id' | 'name' | 'text'>, [number, string]>(
    'SELECT id, name, text FROM instruction_presets WHERE user_id = ? AND id = ?',
  );
  const findByName = db.query<DraftRow & { id: string; sectionsJson: string | null }, [number, string]>(`
    SELECT id, text, world_id AS worldId, sections_json AS sectionsJson FROM instruction_presets WHERE user_id = ? AND name = ?
  `);
  const insert = db.query(`
    INSERT INTO instruction_presets (id, user_id, name, text, world_id, sections_json)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, name) DO NOTHING
  `);
  const update = db.query(`
    UPDATE instruction_presets SET text = ?, world_id = ?, sections_json = ?, revision = revision + 1 WHERE user_id = ? AND id = ?
  `);
  const rename = db.query('UPDATE OR IGNORE instruction_presets SET name = ?1, revision = revision + (name <> ?1) WHERE user_id = ?2 AND id = ?3');
  const remove = preparePresetRemoval(db, 'instruction_presets');
  const deactivate = db.query('UPDATE instruction_presets SET active = 0 WHERE user_id = ? AND active = 1');
  const activate = db.query('UPDATE instruction_presets SET active = 1 WHERE user_id = ? AND id = ?');

  function select(userId: number, id: string) {
    deactivate.run(userId);
    activate.run(userId, id);
  }

  const createPreset = db.transaction((userId: number, name: string, draft: InstructionDraft, apply = true): PresetWriteResult => {
    const id = randomUUID();
    if (!insert.run(id, userId, name, draft.text, draft.worldId ?? null, serializeSections(draft)).changes) return 'duplicate';
    if (apply) select(userId, id);
    return 'saved';
  });
  const savePreset = db.transaction((userId: number, id: string, draft: UpdateInstructionPreset): PresetWriteResult => {
    const current = find.get(userId, id);
    if (!current) return 'missing-preset';
    const worldId = draft.worldId ?? null;
    const sectionsJson = serializeSections(draft);
    if (draft.revision !== current.revision) {
      const repeated = draft.revision + 1 === current.revision && current.text === draft.text && current.worldId === worldId &&
        current.sectionsJson === sectionsJson;
      return repeated ? 'saved' : 'conflict';
    }
    update.run(draft.text, worldId, sectionsJson, userId, id);
    return 'saved';
  });
  const applyPreset = db.transaction((userId: number, id: string) => {
    if (!find.get(userId, id)) return false;
    select(userId, id);
    return true;
  });
  const renamePreset = db.transaction((userId: number, id: string, name: string): PresetWriteResult => {
    if (!find.get(userId, id)) return 'missing-preset';
    return rename.run(name, userId, id).changes ? 'saved' : 'duplicate';
  });
  const copyPreset = db.transaction((userId: number, id: string, name: string): PresetWriteResult => {
    const source = find.get(userId, id);
    if (!source) return 'missing-preset';
    return insert.run(randomUUID(), userId, name, source.text, source.worldId, source.sectionsJson).changes ? 'saved' : 'duplicate';
  });

  return {
    read(userId: number): InstructionSettings {
      const rows = list.all(userId);
      return {
        activePresetId: rows.find(({ active }) => active)?.id ?? null,
        presets: rows.map(({ id, name, revision, worldTitle, ...draft }) =>
          ({ id, name, revision, ...readDraft(draft), ...(worldTitle ? { worldTitle } : {}) })),
      };
    },
    active(userId: number) {
      const row = findActive.get(userId);
      return row && { ...readDraft(row), id: row.id, name: row.name };
    },
    chatPreset: (userId: number, chatId: string) => findChatPreset.get(userId, chatId),
    choices: (userId: number) => choices.all(userId),
    preset(userId: number, id: string) {
      const row = find.get(userId, id);
      return row && { id: row.id, name: row.name, ...readDraft(row), revision: row.revision };
    },
    realmPreset: (userId: number, id: string) => findRealmPreset.get(userId, id),
    restoreRealmPreset(userId: number, preset: RealmInstructionPreset) {
      const originalName = readPresetName(preset.name)!;
      const sectionsJson = serializeSections(readInstructionContent(preset)!);
      for (let copy = 1; ; copy++) {
        const suffix = copy === 1 ? '' : ` (${copy})`;
        const name = originalName.slice(0, presetNameLimit - suffix.length).toWellFormed().trimEnd() + suffix;
        const existing = findByName.get(userId, name);
        if (existing?.text === preset.text && existing.worldId === null && existing.sectionsJson === sectionsJson) return existing.id;
        if (!existing) {
          const id = randomUUID();
          insert.run(id, userId, name, preset.text, null, sectionsJson);
          return id;
        }
      }
    },
    clearActive: (userId: number) => deactivate.run(userId),
    createPreset: createPreset.immediate,
    applyPreset: applyPreset.immediate,
    renamePreset: renamePreset.immediate,
    copyPreset: copyPreset.immediate,
    savePreset: savePreset.immediate,
    removePreset: remove,
  };
}
