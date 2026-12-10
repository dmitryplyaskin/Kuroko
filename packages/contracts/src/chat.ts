import type { Provider } from './connectionSettings';
import type { ChatInstructionSelection } from './instructions';
import type { JsonObject, JsonValue, LlmInputBreakdown } from './llm';
import type { PersonaSelectionResult } from './personas';
import type { RealmSummary } from './realms';
import type { Variable } from './variables';

export type ChatToolCall = {
  id: string;
  name: string;
  arguments: JsonObject;
  result: JsonValue;
  modelResult?: JsonValue;
  isError?: boolean;
  /** UTF-16 offset in the assistant message's text. Older messages omit this. */
  textOffset?: number;
};

export type ChatReasoningBlock = {
  text: string;
  /** UTF-16 offset in the assistant message's text. */
  textOffset: number;
  /** Omitted for reasoning before the first tool batch. */
  afterToolCallId?: string;
};

export type ChatMessageAuthor = { personaId: string; name: string; avatarId?: string };

export type ChatMessage = {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  /** Server-rendered text for a player message. The editable source remains in text. */
  renderedText?: string;
  /** Prepared, saved input for the model. The player still sees and edits the original. */
  modelText?: string;
  inputTransformId?: string;
  /** Older messages store their reasoning in a single block. */
  reasoning?: string;
  reasoningBlocks?: ChatReasoningBlock[];
  time: number;
  edited?: boolean;
  toolCalls?: ChatToolCall[];
  realmStart?: { id: string; title: string };
  replyContext?: ChatReplyContext;
  /** Persona recorded by the server when a player message is first saved. */
  author?: ChatMessageAuthor;
};

export type ChatModel = { provider: Provider; model: string };
export type ChatPromptContext = { personaId: string | null; instructionVersion: string | null };
export type ChatReplyContext = ChatPromptContext & { model: ChatModel };
type ChatStatusPersona = { id: string; name: string | null };
export type ChatWarning = { key: string } & (
  { kind: 'model'; previous: ChatModel; current: ChatModel } |
  { kind: 'persona'; previous: ChatStatusPersona | null; current: ChatStatusPersona | null } |
  { kind: 'instructions' }
);
export type ChatStatus = {
  warnings: ChatWarning[];
  connectionIssue?: 'missing_preset' | 'missing_key';
  usesWorldSearch: boolean;
  instructions: ChatInstructionSelection;
};

export function chatMessageText({ text, renderedText }: ChatMessage): string {
  return renderedText ?? text;
}

export function chatReplyPrompt(messages: readonly ChatMessage[], replaceId?: number): ChatMessage | undefined {
  const last = messages.at(-1);
  if (replaceId !== undefined && (last?.role !== 'assistant' || last.id !== replaceId)) return;
  const prompt = replaceId === undefined ? last : messages.at(-2);
  if (prompt?.role === 'user' && prompt.id < Number.MAX_SAFE_INTEGER - 2) return prompt;
}

export type ChatSummary = { id: string; title: string; createdAt: number; updatedAt: number; revision: number; realmId?: string };
export type ChatListItem = ChatSummary & { realmTitle?: string; realmHasAvatar?: true; lastMessage?: string };
export type DeleteChatRequest = { revision: number };
export type ChatCopyRequest = { id: string; title?: string };
export type ChatCreateRequest = {
  realmId: string;
  /** Reuse this client-generated ID when retrying creation. */
  id?: string;
};
export const chatTitleLimit = 64;

export function readChatTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const title = value.trim();
  if (title && title.isWellFormed() && !/\p{Cc}/u.test(title) && Array.from(title).length <= chatTitleLimit) return title;
}

export type StandardChatSceneState = {
  location: string | null;
  participants: string[];
  situation: string;
  openThreads: string[];
  tracked?: JsonObject;
};
export type ChatSceneState = StandardChatSceneState | { fields: JsonObject };
export type ChatSceneContext = { workerId: string; workerName: string; throughMessageId: number; state: ChatSceneState };

export function sceneSnapshotData(state: ChatSceneState): JsonObject {
  return 'fields' in state ? state.fields : state;
}

export const chatActivityKinds = ['reply', 'instruction', 'scene', 'model', 'tool', 'agent'] as const;
export const chatActivityStatuses = ['running', 'completed', 'failed', 'stopped'] as const;
export type ChatInstructionDetails = { instruction: string; systemOnly?: true };
export type ChatActivityEntry = {
  id: string;
  kind: (typeof chatActivityKinds)[number];
  status: (typeof chatActivityStatuses)[number];
  time: number;
  duration?: number;
  name?: string;
  agentId?: string;
  details: JsonObject;
};
export type ChatActivityTurn = { promptId: number; entries: ChatActivityEntry[] };
export type ChatReplyVariants = { index: number; total: number };
export type ChatReplyVariantSelection = { replyId: number; index: number };
export type ChatReplyRequest = { revision: number; replaceId?: number };
export type ChatVariableOverride = { name: string; owner: string; value: JsonValue };
export type ChatVariableChange = { name: string; owner: string; value?: JsonValue };
export type ChatVariable = {
  definition: Variable;
  owner: string;
  value: JsonValue;
  source: 'persona' | 'world' | 'chat';
  fixed?: true;
  conflict?: true;
  overridden?: true;
};
export type ChatInputTransform = { id: string; messageId: number; preparedText?: string; transformRevision?: number };
export type ChatInputPreviewRequest = { id: string; revision: number; text: string; transformRevision?: number };
export type ChatInputPreviewResponse = { text: string; transformRevision?: number };
export type ChatSnapshot = { revision: number; messages: ChatMessage[]; gmMode?: boolean; activity?: ChatActivityTurn; replaceId?: number; inputTransform?: ChatInputTransform };
export type ChatRealm = Pick<RealmSummary, 'id' | 'title' | 'hasAvatar'>;
export type SavedChat = ChatSummary & Omit<ChatSnapshot, 'gmMode' | 'activity' | 'replaceId'> & {
  gmMode: boolean;
  realm?: ChatRealm;
  activity?: ChatActivityTurn[];
  replyVariants?: Record<number, ChatReplyVariants>;
  variableOverrides?: ChatVariableOverride[];
};
export type ChatNavigationResult = SavedChat & { personaSelection: PersonaSelectionResult };
export type ChatTokenCountRequest = { revision: number; draft: string };
export type ChatLogTokenBreakdowns = {
  openingTokens?: number;
  [requestKey: `${number}:${string}`]: LlmInputBreakdown;
};
export type ChatTokenCount = { kind: 'unavailable' } | {
  kind: 'estimate' | 'provider';
  inputTokens: number;
  draftTokens?: number;
  contextTokens?: number;
};
