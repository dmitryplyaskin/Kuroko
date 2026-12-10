import type { ChatModel, ChatStatus, ChatWarning, SavedChat } from '@kuroko/contracts/chat';
import { isProvider } from '@kuroko/contracts/connectionSettings';
import { createHash } from 'node:crypto';
import type { createAgentsStore } from '../agents/agentsStore';
import type { createConnectionStore } from '../connection/connectionStore';
import type { createChatTemplate } from '../instructions/chatPrompt';
import type { createInstructionStore } from '../instructions/instructionStore';
import { record } from '../llm/json';
import type { createPersonaStore } from '../personas/personaStore';
import type { createToolsStore } from '../tools/toolsStore';
import type { createChatStore } from './chatStore';

function warningKey(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('base64url');
}

function legacyModel(chat: SavedChat, replyIndex: number, activity: ReturnType<typeof createChatStore>['replyActivity']): ChatModel | undefined {
  const prompt = chat.messages[replyIndex - 1];
  if (prompt?.role !== 'user') return;
  const entries = activity(chat.id, prompt.id);
  if (entries?.some((entry) => !entry.agentId && entry.kind === 'reply' && entry.status !== 'completed')) return;
  const last = entries?.findLast((entry) => !entry.agentId && entry.kind === 'model' && entry.status === 'completed');
  const { provider, model } = record(last?.details.response) ?? {};
  if (isProvider(provider) && typeof model === 'string') return { provider, model };
}

export function createChatStatus(
  activity: ReturnType<typeof createChatStore>['replyActivity'], presets: ReturnType<typeof createConnectionStore>,
  personas: ReturnType<typeof createPersonaStore>, chatTemplate: ReturnType<typeof createChatTemplate>,
  tools: ReturnType<typeof createToolsStore>, agents: ReturnType<typeof createAgentsStore>,
  instructionChoices: ReturnType<typeof createInstructionStore>['choices'],
) {
  return (userId: number, chat: SavedChat): ChatStatus => {
    const { version, chatPresetId, active } = chatTemplate(userId, chat);
    const warnings: ChatWarning[] = [];
    const replyIndex = chat.messages.findLastIndex((message) => message.role === 'assistant' && !message.realmStart);
    const previous = chat.messages[replyIndex]?.replyContext;
    const preset = presets.find(userId);
    const previousModel = previous?.model ?? legacyModel(chat, replyIndex, activity);
    if (previousModel && preset && (previousModel.provider !== preset.provider || previousModel.model !== preset.model)) {
      const current = { provider: preset.provider, model: preset.model };
      warnings.push({ kind: 'model', previous: previousModel, current, key: warningKey(previousModel, current) });
    }
    if (previous) {
      const selected = personas.selection(userId);
      if (previous.personaId !== selected.id) {
        const previousPersona = previous.personaId === null ? null : {
          id: previous.personaId, name: personas.find(userId, previous.personaId)?.name ?? null,
        };
        warnings.push({ kind: 'persona', previous: previousPersona,
          current: selected.id === null ? null : { id: selected.id, name: selected.name }, key: warningKey(previous.personaId, selected.id) });
      }
      if (previous.instructionVersion !== version) {
        warnings.push({ kind: 'instructions', key: warningKey(previous.instructionVersion, version) });
      }
    }
    const { realmId } = chat;
    const enabled = realmId ? tools.list(userId) : [];
    const direct = chat.gmMode && enabled.includes('searchWorld');
    const delegated = !direct && enabled.includes('subagent') && tools.subagentPresetId(userId) !== null && (
      tools.temporaryAgentTools(userId, enabled).includes('searchWorld') ||
      agents.list(userId).some(({ enabled, worldId, tools: allowed }) => enabled && (!worldId || worldId === realmId) && allowed.includes('searchWorld')));
    const connectionIssue = !preset ? 'missing_preset' : preset.provider !== 'custom' && !preset.keyId ? 'missing_key' : undefined;
    return { warnings, connectionIssue, usesWorldSearch: direct || delegated,
      instructions: { chatPresetId, active, choices: instructionChoices(userId) } };
  };
}
