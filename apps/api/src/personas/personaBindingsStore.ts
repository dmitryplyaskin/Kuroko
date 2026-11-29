import type {
  PersonaBindingChange, PersonaBindingContext, PersonaBindingDetails, PersonaBindings, PersonaBindingTarget,
  PersonaBindingUpdate, PersonaChatBindingTarget, PersonaWorldBindingTarget,
} from '@kuroko/contracts/personas';
import type { Database } from 'bun:sqlite';

type WorldRow = PersonaBindingTarget & { hasAvatar: 0 | 1 };
type ChatRow = Omit<PersonaChatBindingTarget, 'realm'> & { realmId: string | null; realmTitle: string | null; hasAvatar: 0 | 1 };

function readWorld({ id, title, hasAvatar }: WorldRow): PersonaWorldBindingTarget {
  return { id, title, ...(hasAvatar && { hasAvatar: true }) };
}

function readChat({ realmId, realmTitle, hasAvatar, ...chat }: ChatRow): PersonaChatBindingTarget {
  return realmId && realmTitle !== null ? { ...chat, realm: readWorld({ id: realmId, title: realmTitle, hasAvatar }) } : chat;
}

export function createPersonaBindingsStore(db: Database) {
  const findDefault = db.query<{ id: string }, [number]>('SELECT persona_id AS id FROM default_personas WHERE user_id = ?');
  const pinDefault = db.query(`
    INSERT INTO default_personas (user_id, persona_id) VALUES (?, ?)
    ON CONFLICT (user_id) DO UPDATE SET persona_id = excluded.persona_id
  `);
  const unpinDefault = db.query('DELETE FROM default_personas WHERE user_id = ? AND persona_id = ?');
  const findPersona = db.query('SELECT 1 FROM personas WHERE user_id = ? AND id = ?');

  function byTarget(table: string, target: string) {
    const find = db.query<{ id: string }, [number, string]>(`SELECT persona_id AS id FROM ${table} WHERE user_id = ? AND target_id = ?`);
    return {
      find: (userId: number, targetId?: string) => targetId ? find.get(userId, targetId)?.id ?? null : null,
      exists: db.query(`SELECT 1 FROM ${target} WHERE user_id = ? AND id = ?`),
      pin: db.query(`
        INSERT INTO ${table} (user_id, target_id, persona_id) VALUES (?, ?, ?)
        ON CONFLICT (target_id) DO UPDATE SET persona_id = excluded.persona_id
      `),
      unpin: db.query(`DELETE FROM ${table} WHERE user_id = ? AND target_id = ? AND persona_id = ?`),
    };
  }

  const world = byTarget('world_personas', 'realms');
  const chat = byTarget('chat_personas', 'chats');
  const listWorlds = db.query<WorldRow, [number, string]>(`
    SELECT realms.id, realms.title, json_type(realms.document_json, '$.avatar') IS NOT NULL AS hasAvatar
    FROM world_personas
    JOIN realms ON realms.id = target_id AND realms.user_id = world_personas.user_id
    WHERE world_personas.user_id = ? AND persona_id = ?
    ORDER BY realms.title_key, realms.id
  `);
  const listChats = db.query<ChatRow, [number, string]>(`
    SELECT chats.id, coalesce(chats.custom_title, chats.title) AS title, chats.created_at AS createdAt,
      realms.id AS realmId, realms.title AS realmTitle, json_type(realms.document_json, '$.avatar') IS NOT NULL AS hasAvatar
    FROM chat_personas
    JOIN chats ON chats.id = target_id AND chats.user_id = chat_personas.user_id
    LEFT JOIN realms ON realms.id = chats.realm_id AND realms.user_id = chats.user_id
    WHERE chat_personas.user_id = ? AND persona_id = ?
    ORDER BY chats.updated_at DESC, chats.id
  `);

  function read(userId: number, { realmId, chatId }: PersonaBindingContext): PersonaBindings {
    return { default: findDefault.get(userId)?.id ?? null, world: world.find(userId, realmId), chat: chat.find(userId, chatId) };
  }

  function details(userId: number, id: string, context: PersonaBindingContext): PersonaBindingDetails {
    return { current: read(userId, context), worlds: listWorlds.all(userId, id).map(readWorld), chats: listChats.all(userId, id).map(readChat) };
  }

  function update(userId: number, id: string, { scope, targetId, pinned }: PersonaBindingUpdate) {
    if (!findPersona.get(userId, id)) return 'persona_not_found';
    if (scope === 'default') {
      (pinned ? pinDefault : unpinDefault).run(userId, id);
    } else {
      const isWorld = scope === 'world';
      const binding = isWorld ? world : chat;
      if (!targetId || !binding.exists.get(userId, targetId)) return isWorld ? 'realm_not_found' : 'chat_not_found';
      (pinned ? binding.pin : binding.unpin).run(userId, targetId, id);
    }
  }

  const change = db.transaction((userId: number, context: PersonaBindingContext, { scope, id, pinned }: PersonaBindingChange) => {
    const error = update(userId, id, { scope, pinned, targetId: scope === 'world' ? context.realmId : context.chatId });
    return error ?? read(userId, context);
  });
  const changeForPersona = db.transaction((userId: number, id: string, context: PersonaBindingContext, change: PersonaBindingUpdate) => {
    const error = update(userId, id, change);
    // The target may have been deleted since the editor loaded its bindings.
    if (error && (change.pinned || error === 'persona_not_found')) return error;
    return details(userId, id, context);
  });

  return {
    read: db.transaction(read),
    change: change.immediate,
    forPersona: db.transaction((userId: number, id: string, context: PersonaBindingContext) =>
      findPersona.get(userId, id) ? details(userId, id, context) : undefined),
    changeForPersona: changeForPersona.immediate,
    forNewChat: (userId: number, realmId?: string) => world.find(userId, realmId) ?? findDefault.get(userId)?.id,
    forSavedChat: chat.find,
  };
}
