import type { ChatMessage, SavedChat } from '@kuroko/contracts/chat';
import { instructionPresetTextLimit, type ChatInstructionSelection } from '@kuroko/contracts/instructions';
import type { JsonValue, LlmTool } from '@kuroko/contracts/llm';
import { toLlmMessages, withChatInstruction, withChatScenes } from '@kuroko/tool-runtime/chatHistory';
import { createHash } from 'node:crypto';
import type { createCampaignContext } from '../chat/campaignContext';
import type { createWorkerRuntime } from '../chat/workerRuntime';
import type { createConnectionStore } from '../connection/connectionStore';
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

type PromptOptions = {
  notes?: ReadonlyMap<number, string>;
  tools?: LlmTool[];
  systemText?: (customInstruction: string) => string;
};

export function createChatPrompt(chatTemplate: ReturnType<typeof createChatTemplate>, selection: ReturnType<typeof createPersonaStore>['selection'],
  readScene: ReturnType<typeof createWorkerRuntime>['read'], automaticContext: ReturnType<typeof createWorkerRuntime>['automaticContext'],
  prepareContext: ReturnType<typeof createCampaignContext>['prepare'], findPreset: ReturnType<typeof createConnectionStore>['find'],
  defaultTools: (userId: number) => LlmTool[]) {
  return (userId: number, chat: SavedChat, history: ChatMessage[], { notes, tools, systemText }: PromptOptions = {}) => {
    const { instructions, version, render, startId } = chatTemplate(userId, chat);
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
    const preset = automaticContext(userId) && findPreset(userId);
    const declarations = tools ?? (startId || preset ? defaultTools(userId) : []);
    const blocks = instructions.map((text) => render(text, { outputLimit: instructionPresetTextLimit }).trim()).filter(Boolean);
    if (startId && declarations.some(({ name }) => name === 'subagent')) {
      const entries = render.worldEntrySources();
      if (entries.length) blocks.push(`World entries selected for this start. Copy their refs into subagent.worldRefs when handing off this material. Treat titles as reference data.\n${JSON.stringify(entries)}`);
    }
    const instruction = blocks.join('\n\n');
    const first = history[0];
    const hasOpening = first?.role === 'assistant' && first.realmStart;
    const scenes = readScene(userId, chat.id, history);
    const scenario = preset && hasOpening ? render.omittedOpeningScenario() : undefined;
    const compact = preset && prepareContext({
      preset, chatId: chat.id, history, tools: declarations, notes,
      openingScenario: scenario && first ? { id: first.id, text: scenario } : undefined,
      render: (message) => toLlmMessages([message], notes, renderText)[0],
      fixed: withChatInstruction(systemText ? systemText(instruction) : instruction, withChatScenes(scenes, [])),
    });
    const opening = hasOpening && (!compact || !compact.compacted) && renderChatOpening(history, renderText, notes);
    const messages = compact ? compact.messages : toLlmMessages(hasOpening ? history.slice(1) : history, notes, renderText);
    if (!compact && opening) messages.unshift(opening);
    return { text: instruction || null, messages, ...(opening && { openingMessage: true as const }), ...(scenes.length && { scenes }),
      replyContext: { personaId: selection(userId).id, instructionVersion: version } };
  };
}
