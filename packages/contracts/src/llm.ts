import type { ConnectionParameters, Provider } from './connectionSettings';
import type { LlmErrorCode } from './errors';
export type { LlmErrorCode } from './errors';

export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export type LlmTool = { name: string; description?: string; parameters: JsonObject };
export type LlmToolChoice = 'auto' | 'none' | 'required' | { name: string };
export type LlmToolCall = {
  type: 'toolCall';
  id: string;
  name: string;
  arguments: JsonObject;
  geminiId?: string;
  geminiSignature?: string;
};
export type AnthropicThinkingBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };
export type LlmAssistantPart =
  | { type: 'text'; text: string; geminiSignature?: string }
  | { type: 'geminiThought'; text: string; geminiSignature: string }
  | { type: 'anthropicThinking'; block: AnthropicThinkingBlock }
  | LlmToolCall;
export type LlmAssistantMessage = {
  role: 'assistant';
  parts: LlmAssistantPart[];
  openrouterReasoning?: JsonObject[];
};
export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | LlmAssistantMessage
  | { role: 'tool'; callId: string; content: JsonValue; isError?: boolean };

export type LlmParameters = Partial<ConnectionParameters>;
export type TextTokenEstimateRequest = { text: string; target?: 'subagent' };
export type TextTokenEstimate = { tokens: number; source: 'model' | 'general' };

export type LlmRequest = {
  presetId?: string;
  /** Conversation history may open with assistant text before the first player message. */
  messages: LlmMessage[];
  parameters?: LlmParameters;
  tools?: LlmTool[];
  toolChoice?: LlmToolChoice;
  stream?: boolean;
  includeReasoning?: boolean;
  /** Include tool definitions in an opt-in streaming event. */
  includeToolDefinitions?: boolean;
  inputTokenBreakdown?: boolean;
  openingMessage?: true;
};

export type LlmUsage = { inputTokens?: number; outputTokens?: number; totalTokens?: number };
export type LlmInputBreakdown = {
  instructionTokens?: number;
  openingTokens?: number;
  userMessageTokens?: number;
  userHistoryTokens?: number;
};
export type LlmFinishReason = 'stop' | 'length' | 'tool_calls' | 'content_filter' | 'other';
export type LlmCompletion = {
  presetId: string;
  provider: Provider;
  model: string;
  message: LlmAssistantMessage;
  reasoning?: string;
  finishReason: LlmFinishReason;
  providerFinishReason: string;
  usage?: LlmUsage;
  inputBreakdown?: LlmInputBreakdown;
  resolvedModel?: string;
  contextTokens: number | null;
  contextLimitExceeded?: boolean;
};

export type LlmErrorBody = { code: LlmErrorCode };
export type LlmTextDelta =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string };
export type LlmEvent =
  | LlmTextDelta
  | { type: 'tool_definitions'; tools: LlmTool[] }
  | { type: 'tool_call'; call: LlmToolCall }
  | { type: 'done'; completion: LlmCompletion }
  | ({ type: 'error' } & LlmErrorBody);
