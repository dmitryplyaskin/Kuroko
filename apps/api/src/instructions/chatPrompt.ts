import type { ChatMessage, SavedChat } from '@kuroko/contracts/chat';
import { instructionPresetTextLimit, type ChatInstructionSelection } from '@kuroko/contracts/instructions';
import type { JsonValue } from '@kuroko/contracts/llm';
import { toLlmMessages } from '@kuroko/tool-runtime/chatHistory';
import { createHash } from 'node:crypto';
import type { createWorkerRuntime } from '../chat/workerRuntime';
import type { createPersonaStore } from '../personas/personaStore';
import type { createRealmStore } from '../realms/realmStore';
import type { createInstructionStore } from './instructionStore';
import { PromptTemplateError, type createPromptRenderer } from './promptTemplate';

export function createChatTemplate(
  store: ReturnType<typeof createInstructionStore>, renderer: ReturnType<typeof createPromptRenderer>,
  worldInstructions: ReturnType<typeof createRealmStore>['instructions'],
) {
  return (userId: number, chat: SavedChat, variables?: Record<string, JsonValue>) => {
    const chatPreset = store.chatPreset(userId, chat.id);
    const draft = chatPreset ?? store.active(userId);
    const first = chat.messages[0];
    const opening = first?.realmStart ? first : undefined;
    const startId = chat.realmId ? opening?.realmStart?.id : undefined;
    const worldId = chat.realmId ?? draft?.worldId;
    const config = chat.realmId ? worldInstructions(userId, chat.realmId) : undefined;
    const preset = chatPreset ? undefined : config?.preset;
    const pinned = preset?.id ? store.realmPreset(userId, preset.id) ?? preset : preset;
    const includeBase = Boolean(chatPreset) || config?.mode !== 'replace';
    const base = includeBase ? draft?.text ?? (chat.realmId ? '{{ world().context }}' : undefined) : undefined;
    const instructions = [base, pinned?.text, config?.text].filter((text): text is string => text !== undefined);
    const active: ChatInstructionSelection['active'] = [];
    if (includeBase && draft) active.push({ scope: chatPreset ? 'chat' : 'default', name: draft.name });
    if (pinned) active.push({ scope: 'world', name: pinned.name });
    const version = instructionVersion(config ? JSON.stringify(instructions) : draft?.text ?? null);
    const { agent: _agent, ...extraVariables } = variables ?? {};
    const render = renderer(userId, { ...extraVariables, chat: { title: chat.title, gm_mode: chat.gmMode } }, worldId, startId,
      includeBase && !draft ? opening?.text.trim() : undefined, { overrides: chat.variableOverrides });
    return { instructions, version, render, worldId, startId, chatPresetId: chatPreset?.id ?? null, active };
  };
}

export function instructionVersion(text: string | null) {
  return text === null ? null : createHash('sha256').update(text).digest('hex');
}

export function renderChatOpening(history: ChatMessage[], render: (text: string) => string, notes?: ReadonlyMap<number, string>) {
  const first = history[0];
  if (!first?.realmStart || first.role !== 'assistant') return;
  const [message] = toLlmMessages([first], notes, render);
  return message?.role === 'assistant' ? message : undefined;
}

export function createChatPrompt(chatTemplate: ReturnType<typeof createChatTemplate>, selection: ReturnType<typeof createPersonaStore>['selection'],
  readScene: ReturnType<typeof createWorkerRuntime>['read']) {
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
    if (latest?.role === 'user' && !(latest.modelText ?? latest.renderedText ?? renderText(latest.text)).trim()) throw new PromptTemplateError();
    const instruction = instructions.map((text) => render(text, { outputLimit: instructionPresetTextLimit }).trim()).filter(Boolean).join('\n\n');
    const hasOpening = history[0]?.role === 'assistant' && history[0].realmStart;
    const opening = renderChatOpening(history, renderText, notes);
    const messages = toLlmMessages(hasOpening ? history.slice(1) : history, notes, renderText);
    if (opening) messages.unshift(opening);
    const scenes = readScene(userId, chat.id, history);
    return { text: instruction || null, messages, ...(opening && { openingMessage: true as const }), ...(scenes.length && { scenes }),
      replyContext: { personaId: selection(userId).id, instructionVersion: version } };
  };
}
