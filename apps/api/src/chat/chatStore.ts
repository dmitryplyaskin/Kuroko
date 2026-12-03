import {
  chatReplyPrompt, type ChatActivityEntry, type ChatCopyRequest, type ChatCreateRequest, type ChatListItem, type ChatMessage, type ChatMessageAuthor, type ChatRealm, type ChatReplyVariantSelection,
  type ChatNavigationResult, type ChatReplyContext, type ChatSnapshot, type ChatSummary, type ChatToolCall, type ChatVariableChange, type ChatVariableOverride, type SavedChat,
} from '@kuroko/contracts/chat';
import { hasTemplateSyntax } from '@kuroko/contracts/instructions';
import type { LlmAssistantMessage } from '@kuroko/contracts/llm';
import { orderedRealmRecords, type SavedRealm } from '@kuroko/contracts/realms';
import { acceptsVariableValue } from '@kuroko/contracts/variables';
import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { createChatTemplate } from '../instructions/chatPrompt';
import { PromptTemplateError, type createPromptRenderer } from '../instructions/promptTemplate';
import type { createPersonaBindingsStore } from '../personas/personaBindingsStore';
import type { createPersonaStore } from '../personas/personaStore';
import type { createCampaignContext } from './campaignContext';
import { defaultChatTitle, lastMessagePreview } from './chatSummary';
import type { createWorkerRuntime } from './workerRuntime';

type SummaryRow = Omit<ChatSummary, 'realmId'> & { realmId: string | null };
type ListRow = SummaryRow & { realmTitle: string | null; realmHasAvatar: 0 | 1; lastMessage: string };
type Row = ListRow & {
  revision: number; messagesJson: string; gmMode: 0 | 1; customTitle: string | null; copiedFrom: string | null; overridesJson: string;
  instructionPresetId: string | null;
};
export type PrivateTurn = {
  notes?: string;
  rounds: { assistant: LlmAssistantMessage; calls: ChatToolCall[] }[];
};
type ReplyVersion = { message: ChatMessage; activity?: ChatActivityEntry[]; privateTurn?: PrivateTurn };

export function createChatStore(
  db: Database, findRealm: (userId: number, id: string) => SavedRealm | null, renderPrompt: ReturnType<typeof createPromptRenderer>,
  chatTemplate: ReturnType<typeof createChatTemplate>,
  personas: Pick<ReturnType<typeof createPersonaStore>, 'avatar' | 'find' | 'select' | 'selection'>,
  bindings: Pick<ReturnType<typeof createPersonaBindingsStore>, 'forNewChat' | 'forSavedChat'>,
  scheduleScene: ReturnType<typeof createWorkerRuntime>['schedule'],
  syncCampaignContext: ReturnType<typeof createCampaignContext>['sync'],
) {
  const list = db.query<ListRow, [number]>(`
    SELECT chats.id, coalesce(chats.custom_title, chats.title) AS title, chats.created_at AS createdAt,
      chats.updated_at AS updatedAt, chats.revision, chats.realm_id AS realmId, chats.last_message AS lastMessage, realms.title AS realmTitle,
      json_type(realms.document_json, '$.avatar') IS NOT NULL AS realmHasAvatar
    FROM chats LEFT JOIN realms ON realms.id = chats.realm_id AND realms.user_id = chats.user_id
    WHERE chats.user_id = ? ORDER BY chats.updated_at DESC, chats.id
  `);
  const find = db.query<Row, [number, string]>(`
    SELECT chats.id, chats.title, chats.created_at AS createdAt, chats.updated_at AS updatedAt, chats.revision,
      messages_json AS messagesJson, last_message AS lastMessage, copied_from AS copiedFrom, variable_overrides_json AS overridesJson,
      instruction_preset_id AS instructionPresetId,
      gm_mode AS gmMode, custom_title AS customTitle, realm_id AS realmId, realms.title AS realmTitle,
      json_type(realms.document_json, '$.avatar') IS NOT NULL AS realmHasAvatar
    FROM chats LEFT JOIN realms ON realms.id = chats.realm_id AND realms.user_id = chats.user_id
    WHERE chats.user_id = ? AND chats.id = ?
  `);
  const insert = db.query(`
    INSERT INTO chats (id, user_id, title, created_at, updated_at, revision, messages_json, realm_id, last_message)
    VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
    ON CONFLICT (id) DO NOTHING
  `);
  const update = db.query(`
    UPDATE chats SET updated_at = ?, revision = revision + 1, messages_json = ?, gm_mode = ?, last_message = ?
    WHERE user_id = ? AND id = ?
  `);
  const findAuthorAvatar = db.query<{ avatar: string }, [number, string, string]>(`
    SELECT image.avatar FROM chat_author_avatars AS image JOIN chats AS chat ON chat.id = image.chat_id
    WHERE chat.user_id = ? AND chat.id = ? AND image.avatar_id = ?
  `);
  const insertAuthorAvatar = db.query(`
    INSERT INTO chat_author_avatars (chat_id, avatar_id, avatar) VALUES (?, ?, ?)
    ON CONFLICT (chat_id, avatar_id) DO NOTHING
  `);
  const pruneAuthorAvatars = db.query(`
    DELETE FROM chat_author_avatars WHERE chat_id = ? AND avatar_id NOT IN (
      SELECT json_extract(message.value, '$.author.avatarId')
      FROM json_each(?) AS message WHERE json_type(message.value, '$.author.avatarId') = 'text'
    )
  `);
  const listPrivate = db.query<{ replyId: number; turnJson: string }, [number, string]>(`
    SELECT turn.reply_id AS replyId, turn.turn_json AS turnJson
    FROM chat_private_turns AS turn JOIN chats AS chat ON chat.id = turn.chat_id
    WHERE chat.user_id = ? AND chat.id = ? ORDER BY turn.reply_id
  `);
  const insertPrivate = db.query(`
    INSERT INTO chat_private_turns (chat_id, reply_id, prompt_id, turn_json) VALUES (?, ?, ?, ?)
  `);
  const deletePrivate = db.query(`
    DELETE FROM chat_private_turns WHERE chat_id = ? AND (reply_id = ? OR prompt_id = ?)
  `);
  const rename = db.query<SummaryRow, [string, number, string]>(`
    UPDATE chats SET custom_title = ? WHERE user_id = ? AND id = ?
    RETURNING id, custom_title AS title, created_at AS createdAt, updated_at AS updatedAt, revision, realm_id AS realmId
  `);
  const remove = db.transaction((userId: number, id: string, revision: number) => {
    const row = find.get(userId, id);
    if (!row) return 'missing' as const;
    if (row.revision !== revision) return 'conflict' as const;
    db.run('DELETE FROM chats WHERE user_id = ? AND id = ?', [userId, id]);
    return 'deleted' as const;
  });
  const listActivity = db.query<{ promptId: number; entriesJson: string }, [string]>(`
    SELECT prompt_id AS promptId, entries_json AS entriesJson FROM chat_activity WHERE chat_id = ? ORDER BY prompt_id
  `);
  const insertActivity = db.query(`
    INSERT INTO chat_activity (chat_id, prompt_id, entries_json) VALUES (?, ?, ?)
    ON CONFLICT (chat_id, prompt_id) DO UPDATE SET entries_json = excluded.entries_json
  `);
  const findActivity = db.query<{ entriesJson: string }, [string, number]>(`
    SELECT entries_json AS entriesJson FROM chat_activity WHERE chat_id = ? AND prompt_id = ?
  `);
  const deleteActivity = db.query('DELETE FROM chat_activity WHERE chat_id = ? AND prompt_id = ?');
  const findPrivate = db.query<{ turnJson: string }, [string, number]>(`
    SELECT turn_json AS turnJson FROM chat_private_turns WHERE chat_id = ? AND reply_id = ?
  `);
  const findVariants = db.query<{ index: number; archivedJson: string }, [string, number]>(`
    SELECT selected_index AS "index", archived_json AS archivedJson FROM chat_reply_variants WHERE chat_id = ? AND reply_id = ?
  `);
  const listVariants = db.query<{ replyId: number; index: number; total: number }, [string]>(`
    SELECT reply_id AS replyId, selected_index AS "index", json_array_length(archived_json) + 1 AS total
    FROM chat_reply_variants WHERE chat_id = ?
  `);
  const upsertVariants = db.query(`
    INSERT INTO chat_reply_variants (chat_id, reply_id, selected_index, archived_json) VALUES (?, ?, ?, ?)
    ON CONFLICT (chat_id, reply_id) DO UPDATE SET selected_index = excluded.selected_index, archived_json = excluded.archived_json
  `);
  const deleteVariants = db.query('DELETE FROM chat_reply_variants WHERE chat_id = ? AND reply_id = ?');

  function activeAuthor(userId: number): { author: ChatMessageAuthor; avatar?: string } | undefined {
    const selection = personas.selection(userId);
    if (selection.id === null) return;
    const avatar = selection.hasAvatar ? personas.avatar(userId, selection.id) ?? undefined : undefined;
    const avatarId = avatar ? createHash('sha256').update(avatar).digest('hex') : undefined;
    return { author: { personaId: selection.id, name: selection.name, avatarId }, avatar };
  }

  function withVariants(chat: SavedChat): SavedChat {
    const variants = listVariants.all(chat.id);
    return variants.length ? {
      ...chat, replyVariants: Object.fromEntries(variants.map(({ replyId, index, total }) => [replyId, { index, total }])),
    } : chat;
  }

  function withActivity(chat: SavedChat): SavedChat {
    const activity = listActivity.all(chat.id).map(({ promptId, entriesJson }) => ({
      promptId, entries: JSON.parse(entriesJson) as ChatActivityEntry[],
    }));
    return activity.length ? { ...chat, activity } : chat;
  }

  function readVariants(id: string, replyId: number) {
    const variants = findVariants.get(id, replyId);
    return variants && { index: variants.index, archived: JSON.parse(variants.archivedJson) as ReplyVersion[] };
  }

  function readVersion(id: string, message: ChatMessage, promptId?: number): ReplyVersion {
    const activity = promptId === undefined ? undefined : findActivity.get(id, promptId);
    const privateTurn = findPrivate.get(id, message.id);
    return {
      message,
      activity: activity ? JSON.parse(activity.entriesJson) as ChatActivityEntry[] : undefined,
      privateTurn: privateTurn ? JSON.parse(privateTurn.turnJson) as PrivateTurn : undefined,
    };
  }

  function clearReplyContext(id: string, replyId: number, promptId: number) {
    deleteActivity.run(id, promptId);
    deletePrivate.run(id, replyId, promptId);
  }

  function archiveReply(id: string, current: ChatMessage, nextId: number, promptId: number) {
    // The selected version lives in the active chat. The array holds the other versions in display order.
    const { index, archived } = readVariants(id, current.id) ?? { index: 0, archived: [] };
    archived.splice(index, 0, readVersion(id, current, promptId));
    if (current.id !== nextId) deleteVariants.run(id, current.id);
    upsertVariants.run(id, nextId, archived.length, JSON.stringify(archived));
    clearReplyContext(id, current.id, promptId);
  }

  function invalidateArchivedContext(id: string, replyId: number, promptDeleted: boolean) {
    const variants = readVariants(id, replyId);
    if (!variants) return;
    const archived = variants.archived.map(({ message, activity }) => ({ message, activity: promptDeleted ? undefined : activity }));
    upsertVariants.run(id, replyId, variants.index, JSON.stringify(archived));
  }

  function withSelection(userId: number, chat: SavedChat): ChatNavigationResult {
    return { ...chat, personaSelection: personas.selection(userId) };
  }

  function open(userId: number, id: string) {
    const row = find.get(userId, id);
    if (row) return withActivity(withVariants(readChat(row)));
  }

  const enter = db.transaction((userId: number, id: string) => {
    const chat = open(userId, id);
    if (!chat) return;
    const persona = bindings.forSavedChat(userId, id);
    if (persona) personas.select(userId, persona);
    return withSelection(userId, chat);
  });

  const create = db.transaction((userId: number, request?: ChatCreateRequest) => {
    const id = request?.id ?? randomUUID();
    if (request?.id) {
      const existing = find.get(userId, id);
      if (existing) return existing.realmId === request.realmId
        ? withSelection(userId, withActivity(withVariants(readChat(existing)))) : 'conflict';
    }
    const savedRealm = request && findRealm(userId, request.realmId);
    if (request && !savedRealm) return 'missing';
    const realmId = savedRealm?.id;
    const personaId = bindings.forNewChat(userId, realmId);
    const persona = personaId ? personas.find(userId, personaId) : undefined;
    const updatedAt = Date.now();
    const title = defaultChatTitle(savedRealm?.realm.title, updatedAt);
    const starts = orderedRealmRecords(savedRealm?.realm.starts ?? []).map(({ record }): ChatMessage => {
      const render = renderPrompt(userId, { chat: { title, gm_mode: false } }, realmId, record.id, undefined, { persona });
      const source = [record.greeting, record.scenario].find((text) => text?.trim()) ?? record.title;
      let text = source;
      try {
        const rendered = render(source);
        if (rendered.trim()) text = rendered;
      } catch (error) {
        if (!(error instanceof PromptTemplateError)) throw error;
        // Keep the opening available for editing when its template cannot be evaluated.
      }
      return { id: 1, role: 'assistant', text, time: updatedAt, realmStart: { id: record.id, title: record.title } };
    });
    const [opening, ...alternatives] = starts;
    const messages = opening ? [opening] : [];
    if (!insert.run(id, userId, title, updatedAt, updatedAt, JSON.stringify(messages), realmId ?? null, lastMessagePreview(opening)).changes) return 'conflict';
    if (alternatives.length) upsertVariants.run(id, 1, 0, JSON.stringify(alternatives.map((message) => ({ message }))));
    if (personaId) personas.select(userId, personaId);
    return withSelection(userId, withVariants({ id, title, createdAt: updatedAt, updatedAt, revision: 0, messages, gmMode: false,
      ...(savedRealm && realmMetadata(savedRealm.id, savedRealm.realm.title, Boolean(savedRealm.realm.avatar))) }));
  });

  const save = db.transaction((userId: number, id: string, { revision, messages, gmMode, activity, replaceId }: ChatSnapshot,
    prepared?: { messageId: number; renderedText: string; modelText: string; transformId: string }) => {
    const row = find.get(userId, id);
    if (!row) return 'missing';
    if (row.revision !== revision && (prepared || row.revision !== revision + 1)) return 'conflict';
    const chat = readChat(row);
    const opening = chat.messages[0];
    const first = messages[0];
    if (opening?.realmStart && first?.id === opening.id && first.role === 'assistant') first.realmStart = opening.realmStart;
    const mode = gmMode ?? Boolean(row.gmMode);
    const previousMessages = new Map(chat.messages.map((message) => [message.id, message]));
    const newAuthor = row.revision === revision && replaceId === undefined &&
      messages.some(({ id, role }) => role === 'user' && previousMessages.get(id)?.role !== 'user')
      ? activeAuthor(userId) : undefined;
    let render: ((text: string) => string) | undefined;
    for (const message of messages) {
      if (message.role !== 'user') continue;
      const previous = previousMessages.get(message.id);
      if (prepared?.messageId === message.id) {
        message.renderedText = prepared.renderedText === message.text ? undefined : prepared.renderedText;
        message.modelText = prepared.modelText;
        message.inputTransformId = prepared.transformId;
      } else if (previous?.role === 'user' && previous.text === message.text) {
        message.renderedText = previous.renderedText;
        message.modelText = previous.modelText;
        message.inputTransformId = previous.inputTransformId;
      } else if (row.revision === revision && hasTemplateSyntax(message.text)) {
        render ??= chatTemplate(userId, { ...chat, messages, gmMode: mode }).render;
        try {
          const rendered = render(message.text);
          if (rendered.trim()) message.renderedText = rendered;
        } catch (error) {
          if (!(error instanceof PromptTemplateError)) throw error;
          // Keep the source editable and let prompt preparation report the template error.
        }
      }
      message.author = previous?.role === 'user' ? previous.author : newAuthor?.author;
    }
    const messagesJson = JSON.stringify(messages);
    const entriesJson = activity && JSON.stringify(activity.entries);
    if (row.revision === revision + 1 && row.messagesJson === messagesJson && mode === Boolean(row.gmMode) &&
        (!activity || findActivity.get(id, activity.promptId)?.entriesJson === entriesJson)) return withVariants(chat);
    if (row.revision !== revision) return 'conflict';
    const updatedAt = Date.now();
    if (replaceId !== undefined) {
      const previous = chat.messages;
      const prompt = chatReplyPrompt(previous, replaceId);
      const reply = messages.at(-1);
      if (mode || !prompt || reply?.role !== 'assistant' || reply.id !== prompt.id + 1 || (activity && activity.promptId !== prompt.id) ||
          JSON.stringify(messages.slice(0, -1)) !== JSON.stringify(previous.slice(0, -1))) return 'conflict';
      archiveReply(id, previous.at(-1)!, reply.id, prompt.id);
    } else if (row.messagesJson !== messagesJson) {
      const current = new Map(messages.map((message, position) => [message.id, { message, position }]));
      const previousMessages = chat.messages;
      let removedAvatar = false;
      for (const [position, previous] of previousMessages.entries()) {
        const next = current.get(previous.id);
        const removed = next?.message.role !== previous.role;
        if (removed || next.message.text !== previous.text) {
          deletePrivate.run(id, previous.id, previous.id);
          const reply = previousMessages[position + 1];
          if (!removed && previous.role === 'user' && reply?.role === 'assistant') invalidateArchivedContext(id, reply.id, false);
        }
        if (previous.role === 'user') {
          if (removed) {
            deleteActivity.run(id, previous.id);
            removedAvatar ||= Boolean(previous.author?.avatarId);
          }
          continue;
        }
        const oldPrompt = previousMessages[position - 1];
        const newPrompt = next && messages[next.position - 1];
        if (!removed && oldPrompt?.id === newPrompt?.id && oldPrompt?.role === newPrompt?.role) continue;
        if (oldPrompt?.role === 'user') clearReplyContext(id, previous.id, oldPrompt.id);
        if (removed) deleteVariants.run(id, previous.id);
        else invalidateArchivedContext(id, previous.id, true);
      }
      if (removedAvatar) pruneAuthorAvatars.run(id, messagesJson);
    }
    if (newAuthor?.avatar) insertAuthorAvatar.run(id, newAuthor.author.avatarId!, newAuthor.avatar);
    update.run(updatedAt, messagesJson, Number(mode), lastMessagePreview(messages.at(-1)), userId, id);
    if (activity && entriesJson) insertActivity.run(id, activity.promptId, entriesJson);
    if (row.messagesJson !== messagesJson) {
      syncCampaignContext(id, chat.messages, messages);
      scheduleScene(userId, id, messages, { previous: chat.messages, replaceId });
    }
    return withVariants({ ...chat, updatedAt, revision: revision + 1, messages, gmMode: mode });
  });

  const publish = db.transaction((
    userId: number, id: string, revision: number, text: string, turn: PrivateTurn,
    { replaceId, activity, replyContext }: { replaceId?: number; activity: ChatActivityEntry[]; replyContext: ChatReplyContext },
  ) => {
    const row = find.get(userId, id);
    if (!row) return 'missing';
    if (row.revision !== revision || !row.gmMode) return 'conflict';
    const chat = readChat(row);
    const prompt = chatReplyPrompt(chat.messages, replaceId);
    if (!prompt) return 'conflict';
    const reply: ChatMessage = { id: prompt.id + 1, role: 'assistant', text, time: Date.now(), replyContext };
    const replaced = replaceId === undefined ? undefined : chat.messages.pop();
    if (replaced) archiveReply(id, replaced, reply.id, prompt.id);
    chat.messages.push(reply);
    update.run(reply.time, JSON.stringify(chat.messages), row.gmMode, lastMessagePreview(reply), userId, id);
    if (activity.length) insertActivity.run(id, prompt.id, JSON.stringify(activity));
    else deleteActivity.run(id, prompt.id);
    insertPrivate.run(id, reply.id, prompt.id, JSON.stringify(turn));
    syncCampaignContext(id, replaced ? [replaced] : [], [reply]);
    scheduleScene(userId, id, chat.messages, replaceId === undefined ? 'afterReply' : 'afterRegenerate');
    return withActivity(withVariants({ ...chat, revision: revision + 1, updatedAt: reply.time }));
  });

  const selectVariant = db.transaction((userId: number, id: string, revision: number, { replyId, index }: ChatReplyVariantSelection) => {
    const row = find.get(userId, id);
    if (!row) return 'missing';
    const chat = readChat(row);
    const position = chat.messages.findIndex((message) => message.id === replyId && message.role === 'assistant');
    const prompt = chat.messages[position - 1];
    const promptId = prompt?.role === 'user' ? prompt.id : undefined;
    const variants = readVariants(id, replyId);
    if (position === -1 || !variants || index > variants.archived.length) return 'conflict';
    if (variants.index === index && (row.revision === revision || row.revision === revision + 1)) {
      return withActivity(withVariants(chat));
    }
    if (row.revision !== revision) return 'conflict';

    const { archived } = variants;
    const previous = chat.messages[position]!;
    archived.splice(variants.index, 0, readVersion(id, previous, promptId));
    const [selected] = archived.splice(index, 1);
    const { message, activity, privateTurn } = selected!;
    chat.messages[position] = { ...message, id: replyId };
    if (promptId !== undefined) {
      clearReplyContext(id, replyId, promptId);
      if (activity) insertActivity.run(id, promptId, JSON.stringify(activity));
      if (privateTurn) insertPrivate.run(id, replyId, promptId, JSON.stringify(privateTurn));
    }
    upsertVariants.run(id, replyId, index, JSON.stringify(archived));
    const updatedAt = Date.now();
    update.run(updatedAt, JSON.stringify(chat.messages), row.gmMode, lastMessagePreview(chat.messages.at(-1)), userId, id);
    syncCampaignContext(id, [previous], [chat.messages[position]!]);
    scheduleScene(userId, id, chat.messages, 'variantChanged');
    return withActivity(withVariants({ ...chat, revision: revision + 1, updatedAt }));
  });

  const setVariable = db.transaction((userId: number, id: string, revision: number, { name, owner, value }: ChatVariableChange) => {
    const row = find.get(userId, id);
    if (!row) return 'missing';
    if (row.revision !== revision && row.revision !== revision + 1) return 'conflict';
    const chat = readChat(row);
    const variable = chatTemplate(userId, chat).render.variables().find(({ definition, owner: key }) => definition.name === name && key === owner);
    if (!variable || (value !== undefined && (variable.fixed || variable.conflict || !acceptsVariableValue(variable.definition, value)))) return 'invalid';
    const overrides = chat.variableOverrides ?? [];
    const previous = overrides.find((entry) => entry.name === name && entry.owner === owner);
    if (JSON.stringify(previous?.value) === JSON.stringify(value)) return withVariants(chat);
    if (row.revision !== revision) return 'conflict';
    const next = overrides.filter((entry) => entry.name !== name || entry.owner !== owner);
    if (value !== undefined) next.push({ name, owner, value });
    db.run('UPDATE chats SET variable_overrides_json = ?, revision = revision + 1 WHERE user_id = ? AND id = ?', [JSON.stringify(next), userId, id]);
    return withVariants({ ...chat, revision: revision + 1, variableOverrides: next.length ? next : undefined });
  });

  const copy = db.transaction((userId: number, sourceId: string, { id, title: name }: ChatCopyRequest) => {
    const existing = find.get(userId, id);
    if (existing) return existing.copiedFrom === sourceId ? readListItem(existing) : 'conflict';
    const source = find.get(userId, sourceId);
    if (!source) return 'missing';
    const createdAt = Date.now();
    const title = defaultChatTitle(source.realmTitle, createdAt);
    const customTitle = name ?? source.customTitle;
    const inserted = db.run(`
      INSERT INTO chats (id, user_id, title, custom_title, created_at, updated_at, revision, messages_json, gm_mode, realm_id,
        last_message, copied_from, variable_overrides_json, instruction_preset_id)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO NOTHING
    `, [id, userId, title, customTitle, createdAt, createdAt, source.messagesJson, source.gmMode, source.realmId,
      source.lastMessage, sourceId, source.overridesJson, source.instructionPresetId]);
    if (!inserted.changes) return 'conflict';
    db.run(`INSERT INTO chat_activity (chat_id, prompt_id, entries_json)
      SELECT ?, prompt_id, entries_json FROM chat_activity WHERE chat_id = ?`, [id, sourceId]);
    db.run(`INSERT INTO chat_private_turns (chat_id, reply_id, prompt_id, turn_json)
      SELECT ?, reply_id, prompt_id, turn_json FROM chat_private_turns WHERE chat_id = ?`, [id, sourceId]);
    db.run(`INSERT INTO chat_reply_variants (chat_id, reply_id, selected_index, archived_json)
      SELECT ?, reply_id, selected_index, archived_json FROM chat_reply_variants WHERE chat_id = ?`, [id, sourceId]);
    db.run(`INSERT INTO chat_author_avatars (chat_id, avatar_id, avatar)
      SELECT ?, avatar_id, avatar FROM chat_author_avatars WHERE chat_id = ?`, [id, sourceId]);
    return readListItem({ ...source, id, title, customTitle, createdAt, updatedAt: createdAt, revision: 0 });
  });

  return {
    authorAvatar: (userId: number, id: string, avatarId: string) => findAuthorAvatar.get(userId, id, avatarId)?.avatar,
    list: (userId: number): ChatListItem[] => list.all(userId).map(readListItem),
    find(userId: number, id: string) {
      const row = find.get(userId, id);
      return row && readChat(row);
    },
    open: db.transaction(open),
    replyActivity(id: string, promptId: number) {
      const activity = findActivity.get(id, promptId);
      return activity ? JSON.parse(activity.entriesJson) as ChatActivityEntry[] : undefined;
    },
    enter: enter.immediate,
    rename(userId: number, id: string, title: string) {
      const row = rename.get(title, userId, id);
      return row && readSummary(row);
    },
    remove: remove.immediate,
    create: create.immediate,
    copy: copy.immediate,
    save: save.immediate,
    revision: (userId: number, id: string) => find.get(userId, id)?.revision,
    variables(userId: number, id: string) {
      const row = find.get(userId, id);
      if (row) return chatTemplate(userId, readChat(row)).render.variables();
    },
    setVariable: setVariable.immediate,
    publish: publish.immediate,
    selectVariant: selectVariant.immediate,
    privateTurns: (userId: number, id: string) => listPrivate.all(userId, id)
      .map(({ replyId, turnJson }) => ({ replyId, turn: JSON.parse(turnJson) as PrivateTurn })),
  };
}

function readSummary({ id, title, createdAt, updatedAt, revision, realmId }: SummaryRow): ChatSummary {
  return { id, title, createdAt, updatedAt, revision, ...(realmId && { realmId }) };
}

function readListItem(row: ListRow & { customTitle?: string | null }): ChatListItem {
  const { realmTitle, realmHasAvatar, lastMessage } = row;
  return { ...readSummary(row), title: row.customTitle ?? row.title,
    ...(realmTitle !== null && { realmTitle }), ...(realmHasAvatar && { realmHasAvatar: true }), ...(lastMessage && { lastMessage }) };
}

function readChat(row: Row): SavedChat {
  const { messagesJson, gmMode, customTitle, realmId, realmTitle, realmHasAvatar, revision } = row;
  const overrides = JSON.parse(row.overridesJson) as ChatVariableOverride[];
  return { ...readSummary(row), title: customTitle ?? row.title, revision, gmMode: Boolean(gmMode), messages: JSON.parse(messagesJson) as ChatMessage[],
    ...(overrides.length && { variableOverrides: overrides }),
    ...(realmId && realmTitle !== null && realmMetadata(realmId, realmTitle, Boolean(realmHasAvatar))) };
}

function realmMetadata(id: string, title: string, hasAvatar: boolean): { realmId: string; realm: ChatRealm } {
  return { realmId: id, realm: { id, title, ...(hasAvatar && { hasAvatar: true }) } };
}
