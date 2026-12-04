import { isConnectionParameter, isConnectionPresetId, type Provider } from '@kuroko/contracts/connectionSettings';
import { openRouterReasoningFields } from '@kuroko/contracts/generationSettings';
import type {
  AnthropicThinkingBlock, LlmAssistantPart, LlmMessage, LlmParameters, LlmRequest, LlmTool, LlmToolChoice,
} from '@kuroko/contracts/llm';
import { jsonObject, jsonValue, record } from './json';
import { LlmError } from './llmErrors';

function invalid(): never {
  throw new LlmError('invalid_request');
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed();
}

export function isToolCallId(value: unknown): value is string {
  return isText(value) && value.length > 0 && value.length <= 256 && !/[\p{Cc}\s]/u.test(value);
}

export function isToolName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z_][\w-]{0,63}$/i.test(value);
}

export function readAnthropicThinking(value: unknown): AnthropicThinkingBlock | undefined {
  const block = record(value);
  if (block?.type === 'thinking' && isText(block.thinking) && isText(block.signature) && block.signature) {
    return { type: block.type, thinking: block.thinking, signature: block.signature };
  }
  if (block?.type === 'redacted_thinking' && isText(block.data) && block.data) {
    return { type: block.type, data: block.data };
  }
}

function readAssistantPart(value: unknown): LlmAssistantPart {
  const part = record(value);
  if (!part) invalid();
  const { type, text, id, name, arguments: args, geminiId, geminiSignature } = part;
  if (geminiSignature !== undefined && !isText(geminiSignature)) invalid();
  if (type === 'text' && isText(text)) return { type, text, geminiSignature };
  if (type === 'geminiThought' && isText(text) && geminiSignature) return { type, text, geminiSignature };
  if (type === 'anthropicThinking') {
    const block = readAnthropicThinking(part.block);
    if (block) return { type, block };
  }
  if (type === 'toolCall' && isToolCallId(id) && isToolName(name) && jsonObject(args) &&
    (geminiId === undefined || isToolCallId(geminiId))) {
    return { type, id, name, arguments: args, geminiId, geminiSignature };
  }
  return invalid();
}

function readMessages(values: unknown): LlmMessage[] {
  if (!Array.isArray(values) || !values.length) invalid();
  let sawUser = false;
  let sawConversation = false;
  const pending = new Set<string>();
  const messages = values.map((value: unknown): LlmMessage => {
    const message = record(value);
    if (!message) invalid();
    const { role, content, callId, isError, parts, openrouterReasoning } = message;

    if (role === 'tool') {
      if (!isToolCallId(callId) || !pending.delete(callId) || !jsonValue(content) || (isError !== undefined && typeof isError !== 'boolean')) {
        invalid();
      }
      return { role, callId, content, isError };
    }

    if (pending.size) invalid();
    if (role === 'system' && !sawConversation && isText(content) && content.trim()) return { role, content };
    if (role === 'user' && isText(content) && content.trim()) {
      sawUser = true;
      sawConversation = true;
      return { role, content };
    }
    if (role === 'assistant' && Array.isArray(parts) && parts.length) {
      if (openrouterReasoning !== undefined &&
        (!Array.isArray(openrouterReasoning) || !openrouterReasoning.every(jsonObject))) invalid();
      const assistantParts = parts.map(readAssistantPart);
      if (!sawUser && assistantParts.some(({ type }) => type !== 'text')) invalid();
      if (!assistantParts.some((part) => part.type === 'toolCall' || (part.type === 'text' && part.text.trim()))) invalid();
      for (const part of assistantParts) {
        if (part.type !== 'toolCall') continue;
        if (pending.has(part.id)) invalid();
        pending.add(part.id);
      }
      sawConversation = true;
      return { role, parts: assistantParts, openrouterReasoning };
    }
    return invalid();
  });
  const last = messages.at(-1)?.role;
  if (pending.size || (last !== 'user' && last !== 'tool')) invalid();
  return messages;
}

export function readTools(value: unknown): LlmTool[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128) invalid();
  const names = new Set<string>();
  return value.map((item: unknown) => {
    const tool = record(item);
    if (!tool) invalid();
    const { name, description, parameters } = tool;
    if (!isToolName(name) || names.has(name) || (description !== undefined && !isText(description)) ||
      !jsonObject(parameters) || parameters.type !== 'object') invalid();
    names.add(name);
    return { name, description, parameters };
  });
}

function readToolChoice(value: unknown, tools: LlmTool[]): LlmToolChoice | undefined {
  if (value === undefined || value === 'auto' || value === 'none') return value;
  if (value === 'required' && tools.length) return value;
  const name = record(value)?.name;
  if (isToolName(name) && tools.some((tool) => tool.name === name)) return { name };
  return invalid();
}

function readParameters(value: unknown): LlmParameters | undefined {
  if (value === undefined) return;
  const params = record(value);
  if (!params) invalid();
  if (Object.entries(params).some(([name, value]) => !isConnectionParameter(name, value))) invalid();
  return params as LlmParameters;
}

export function readLlmRequest(value: unknown): LlmRequest {
  const input = record(value);
  if (!input) invalid();
  if (Object.keys(input).some((key) => !['presetId', 'messages', 'parameters', 'tools', 'toolChoice', 'stream', 'includeReasoning', 'includeToolDefinitions', 'inputTokenBreakdown', 'openingMessage'].includes(key))) invalid();
  const { presetId, messages, parameters, tools, toolChoice, stream, includeReasoning, includeToolDefinitions, inputTokenBreakdown, openingMessage } = input;
  if ((presetId !== undefined && !isConnectionPresetId(presetId)) ||
    (stream !== undefined && typeof stream !== 'boolean') ||
    (includeReasoning !== undefined && typeof includeReasoning !== 'boolean') ||
    (includeToolDefinitions !== undefined && typeof includeToolDefinitions !== 'boolean') ||
    (inputTokenBreakdown !== undefined && typeof inputTokenBreakdown !== 'boolean') ||
    (openingMessage !== undefined && openingMessage !== true)) invalid();
  const declarations = readTools(tools);
  return {
    presetId, stream, includeReasoning, includeToolDefinitions, inputTokenBreakdown, openingMessage,
    messages: readMessages(messages), parameters: readParameters(parameters),
    tools: declarations, toolChoice: readToolChoice(toolChoice, declarations),
  };
}

export function validateParameterOverrides(provider: Provider, parameters: LlmParameters | undefined) {
  if (!parameters) return;
  if (Object.entries(parameters).some(([name, value]) => !isConnectionParameter(name, value, provider))) invalid();
  if (provider === 'openrouter' && openRouterReasoningFields.filter((field) => parameters[field] != null).length > 1) invalid();
}
