import type { InstructionBindingChange, InstructionBindingContext, InstructionBindings } from '@kuroko/contracts/instructions';
import type { Database } from 'bun:sqlite';
import type { createRealmStore } from '../realms/realmStore';
import type { createInstructionStore } from './instructionStore';

export function createInstructionBindings(db: Database, presets: ReturnType<typeof createInstructionStore>, realms: ReturnType<typeof createRealmStore>) {
  const findChat = db.query<{ presetId: string | null }, [number, string]>(`
    SELECT instruction_preset_id AS presetId FROM chats WHERE user_id = ? AND id = ?
  `);
  const updateChat = db.query('UPDATE chats SET instruction_preset_id = ? WHERE user_id = ? AND id = ?');

  function read(userId: number, { realmId, chatId }: InstructionBindingContext): InstructionBindings {
    return {
      default: presets.active(userId)?.id ?? null,
      world: realmId ? realms.instructions(userId, realmId)?.preset?.id ?? null : null,
      chat: chatId ? findChat.get(userId, chatId)?.presetId ?? null : null,
    };
  }

  const change = db.transaction((userId: number, context: InstructionBindingContext, update: InstructionBindingChange) => {
    const { scope, presetId, expectedPresetId } = update;
    const chat = scope === 'chat' && context.chatId ? findChat.get(userId, context.chatId) : null;
    if (scope === 'chat' && !chat) return 'chat_not_found' as const;
    const world = scope === 'world' && context.realmId ? realms.find(userId, context.realmId) : null;
    if (scope === 'world' && !world) return 'realm_not_found' as const;
    const current = read(userId, context);
    if (current[scope] === presetId) return current;
    if (current[scope] !== expectedPresetId) return 'preset_conflict' as const;
    const preset = presetId === null ? null : presets.preset(userId, presetId);
    if (presetId !== null && !preset) return 'preset_not_found' as const;

    if (scope === 'default') {
      if (preset) presets.applyPreset(userId, preset.id);
      else presets.clearActive(userId);
    } else if (chat && context.chatId) {
      updateChat.run(presetId, userId, context.chatId);
    } else if (world) {
      const { instructions, ...realm } = world.realm;
      const text = instructions?.text;
      const next = preset || text ? {
        ...realm, instructions: {
          mode: instructions?.mode ?? 'replace' as const,
          ...(preset && { preset: { id: preset.id, name: preset.name, text: preset.text, sections: preset.sections } }),
          ...(text && { text }),
        },
      } : realm;
      realms.save(userId, world.id, { revision: world.revision, realm: next });
    }
    return read(userId, context);
  });

  return { read: db.transaction(read), change: change.immediate };
}
