import type { ChatMessage, SavedChat } from '@kuroko/contracts/chat';
import { toLlmMessages } from '@kuroko/tool-runtime/chatHistory';
import { createHash } from 'node:crypto';
import type { createPersonaStore } from '../personas/personaStore';
import type { createRealmStore } from '../realms/realmStore';
import type { createInstructionStore } from './instructionStore';
import { PromptTemplateError, type createPromptRenderer } from './promptTemplate';

export function createChatTemplate(
  store: ReturnType<typeof createInstructionStore>, renderer: ReturnType<typeof createPromptRenderer>,
  worldInstructions: ReturnType<typeof createRealmStore>['instructions'],
) {
  return (userId: number, chat: SavedChat) => {
    const draft = store.active(userId);
    const first = chat.messages[0];
    const opening = first?.realmStart ? first : undefined;
    const startId = chat.realmId ? opening?.realmStart?.id : undefined;
    const worldId = chat.realmId ?? draft?.worldId;
    const config = chat.realmId ? worldInstructions(userId, chat.realmId) : undefined;
    const preset = config?.preset;
    const pinned = preset?.id ? store.realmPreset(userId, preset.id) ?? preset : preset;
    const includeBase = config?.mode !== 'replace';
    const base = includeBase ? draft?.text ?? (chat.realmId ? '{{ world().context }}' : undefined) : undefined;
    const instructions = [base, pinned?.text, config?.text].filter((text): text is string => text !== undefined);
    const version = instructionVersion(config ? JSON.stringify(instructions) : draft?.text ?? null);
    const render = renderer(userId, { chat: { title: chat.title, gm_mode: chat.gmMode } }, worldId, startId,
      includeBase && !draft ? opening?.text.trim() : undefined, { overrides: chat.variableOverrides });
    return { instructions, version, render, worldId, startId };
  };
}

export function instructionVersion(text: string | null) {
  return text === null ? null : createHash('sha256').update(text).digest('hex');
}

export function createChatPrompt(chatTemplate: ReturnType<typeof createChatTemplate>, selection: ReturnType<typeof createPersonaStore>['selection']) {
  return (userId: number, chat: SavedChat, history: ChatMessage[], notes?: ReadonlyMap<number, string>) => {
    const { instructions, version, render } = chatTemplate(userId, chat);
    const rendered = new Map<string, string>();
    const renderText = (text: string) => {
      const cached = rendered.get(text);
      if (cached !== undefined) return cached;
      const result = render(text);
      rendered.set(text, result);
      return result;
    };
    const latest = history.at(-1);
    if (latest?.role === 'user' && !(latest.renderedText ?? renderText(latest.text)).trim()) throw new PromptTemplateError();
    const instruction = instructions.map((text) => renderText(text).trim()).filter(Boolean).join('\n\n');
    return { text: instruction || null, messages: toLlmMessages(history, notes, renderText),
      replyContext: { personaId: selection(userId).id, instructionVersion: version } };
  };
}
