import { isLlmErrorCode } from '@kuroko/contracts/errors';
import type { ChatActivityEntry, ChatCopyRequest, ChatCreateRequest, ChatListItem, ChatLogTokenBreakdowns, ChatNavigationResult, ChatReasoningBlock, ChatReplyContext, ChatReplyRequest, ChatReplyVariantSelection, ChatSnapshot, ChatStatus, ChatSummary, ChatTokenCount, ChatTokenCountRequest, ChatToolCall, SavedChat } from '@kuroko/contracts/chat';
import type { ChatVariable, ChatVariableChange } from '@kuroko/contracts/chat';
import type { ChatInputPreviewRequest, ChatInputPreviewResponse } from '@kuroko/contracts/chat';
import type { ApplyChatMemoryReview, ChatMemory } from '@kuroko/contracts/chatMemory';
import type { ActiveChatInstruction } from '@kuroko/contracts/instructions';
import type { PluginToolCallResponse, PluginToolCallRequest } from '@kuroko/contracts/serverPlugin';
import type { LlmAssistantPart, LlmCompletion, LlmEvent, LlmMessage, LlmRequest, LlmTextDelta, LlmTool, LlmToolCall } from '@kuroko/contracts/llm';
import { readSubagentResultName, type DelegateTaskApiRequest, type DelegateTaskEvent, type DelegateTaskResult, type ToolId } from '@kuroko/contracts/tools';
import type { ChatWorkersStatus } from '@kuroko/contracts/workers';
import { createSubagentBatch, runToolCall, toolDeclarations } from '@kuroko/tool-runtime';
import { chatInstructionActivity, chatSceneActivity, createChatActivity, recordModelRequest } from '@kuroko/tool-runtime/chatActivity';
import { toLlmMessages, withChatInstruction, withChatScenes } from '@kuroko/tool-runtime/chatHistory';
import type { ActiveSession } from '../../platform/session/model';
import { sessionRequest, sessionResponse } from '../../platform/session/request';
import { ApiError, errorCode } from '../../shared/http/api';
import type { ActiveSubagent } from './message';

export const chatApi = {
  list: (session: ActiveSession, signal?: AbortSignal) => sessionRequest<ChatListItem[]>(session, '/chats', { signal }),
  create: (session: ActiveSession, body?: ChatCreateRequest) => sessionRequest<ChatNavigationResult>(session, '/chats', { method: 'POST', body }),
  copy: (session: ActiveSession, id: string, body: ChatCopyRequest) =>
    sessionRequest<ChatListItem>(session, `/chats/${encodeURIComponent(id)}/copy`, { method: 'POST', body }),
  open: (session: ActiveSession, id: string) => sessionRequest<SavedChat>(session, `/chats/${encodeURIComponent(id)}`),
  status: (session: ActiveSession, id: string, signal: AbortSignal) =>
    sessionRequest<ChatStatus>(session, `/chats/${encodeURIComponent(id)}/status`, { signal }),
  workerStatus: (session: ActiveSession, id: string, details: boolean, signal: AbortSignal) =>
    sessionRequest<ChatWorkersStatus>(session, `/chats/${encodeURIComponent(id)}/workers${details ? '?details=1' : ''}`, { signal }),
  memory: (session: ActiveSession, id: string, signal: AbortSignal) =>
    sessionRequest<ChatMemory>(session, `/chats/${encodeURIComponent(id)}/memory`, { signal }),
  reviewMemory: (session: ActiveSession, id: string, signal: AbortSignal) =>
    sessionRequest<ChatMemory>(session, `/chats/${encodeURIComponent(id)}/memory/review`, { method: 'POST', signal }),
  applyMemoryReview: (session: ActiveSession, id: string, body: ApplyChatMemoryReview, signal: AbortSignal) =>
    sessionRequest<ChatMemory>(session, `/chats/${encodeURIComponent(id)}/memory/apply`, { method: 'POST', body, signal }),
  countTokens: (session: ActiveSession, id: string, body: ChatTokenCountRequest, signal: AbortSignal) =>
    sessionRequest<ChatTokenCount>(session, `/chats/${encodeURIComponent(id)}/token-count`, {
      method: 'POST', body, signal, timeoutMs: 45_000,
    }),
  archivedTokenCounts: (session: ActiveSession, id: string, revision: number, signal: AbortSignal) =>
    sessionRequest<ChatLogTokenBreakdowns>(session, `/chats/${encodeURIComponent(id)}/token-log?revision=${revision}`, { signal, timeoutMs: 35_000 }),
  enter: (session: ActiveSession, id: string) =>
    sessionRequest<ChatNavigationResult>(session, `/chats/${encodeURIComponent(id)}/open`, { method: 'POST' }),
  rename: (session: ActiveSession, id: string, title: string) =>
    sessionRequest<ChatSummary>(session, `/chats/${encodeURIComponent(id)}/title`, { method: 'PUT', body: { title } }),
  remove: (session: ActiveSession, id: string, revision: number) =>
    sessionRequest<void>(session, `/chats/${encodeURIComponent(id)}`, { method: 'DELETE', body: { revision } }),
  save: (session: ActiveSession, id: string, body: ChatSnapshot, signal?: AbortSignal) =>
    sessionRequest<SavedChat>(session, `/chats/${encodeURIComponent(id)}`, {
      method: 'PUT', body: { ...body, messages: body.messages.map(({ author: _author, renderedText: _renderedText, modelText: _modelText, inputTransformId: _inputTransformId, ...message }) => message) },
      signal, ...(body.inputTransform && { timeoutMs: 45_000 }),
    }),
  previewInput: (session: ActiveSession, id: string, body: ChatInputPreviewRequest, signal: AbortSignal) =>
    sessionRequest<ChatInputPreviewResponse>(session, `/chats/${encodeURIComponent(id)}/prepare-input`,
      { method: 'POST', body, signal, timeoutMs: 45_000 }),
  selectVariant: (session: ActiveSession, id: string, body: ChatReplyVariantSelection & { revision: number }) =>
    sessionRequest<SavedChat>(session, `/chats/${encodeURIComponent(id)}/reply-variant`, { method: 'PUT', body }),
  variables: (session: ActiveSession, id: string) =>
    sessionRequest<ChatVariable[]>(session, `/chats/${encodeURIComponent(id)}/variables`),
  setVariable: (session: ActiveSession, id: string, body: ChatVariableChange & { revision: number }) =>
    sessionRequest<SavedChat>(session, `/chats/${encodeURIComponent(id)}/variables`, { method: 'PUT', body }),
  replyPrompt: (session: ActiveSession, id: string, body: ChatReplyRequest, signal: AbortSignal) =>
    sessionRequest<ActiveChatInstruction>(session, `/chats/${encodeURIComponent(id)}/reply-prompt`, { method: 'POST', body, signal }),
  gmReply: (session: ActiveSession, { id, revision }: SavedChat, signal: AbortSignal, replaceId?: number) =>
    sessionRequest<SavedChat>(session, `/chats/${encodeURIComponent(id)}/gm-reply`, {
      method: 'POST', body: { revision, replaceId }, signal, timeoutMs: 310_000,
    }),
};

export function readChatPrompt(session: ActiveSession, chatId: string, signal: AbortSignal) {
  const query = new URLSearchParams({ chat: chatId });
  return sessionRequest<ActiveChatInstruction>(session, `/settings/instructions/active?${query}`, { signal });
}

export function chatPromptMessages({ text, messages, scenes }: ActiveChatInstruction, fallback: ChatSnapshot['messages']): LlmMessage[] {
  return withChatInstruction(text, withChatScenes(scenes, messages ?? toLlmMessages(fallback)));
}

const maxToolRounds = 16;

export type ChatReplyDelta = Extract<LlmTextDelta, { type: 'text_delta' }> | ({ type: 'reasoning_delta' } & ChatReasoningBlock);

function readEvent(frame: string): LlmEvent | DelegateTaskEvent | undefined {
  const lines = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'));
  if (!lines.length) return;
  try {
    const event = JSON.parse(lines.map((line) => line.slice(5).replace(/^ /, '')).join('\n')) as LlmEvent | DelegateTaskEvent | null;
    if (event && typeof event.type === 'string') return event;
  } catch {
    // An invalid frame must fail the request without discarding text already displayed.
  }
  throw new ApiError(502, 'invalid_response');
}

export async function streamChatReply(
  session: ActiveSession, chat: SavedChat, enabledTools: readonly ToolId[], signal: AbortSignal,
  onDelta: (delta: ChatReplyDelta) => void, onContent: (text: string, calls: ChatToolCall[], reasoning: ChatReasoningBlock[]) => void,
  onSubagentActivity: (active: readonly ActiveSubagent[]) => void, start: ReturnType<typeof createChatActivity>,
  onActivity: (entry: ChatActivityEntry) => void, uniqueToolIds: boolean, replaceId?: number,
): Promise<{ text: string; replyContext?: ChatReplyContext }> {
  const { id: chatId, revision } = chat;
  const messages = replaceId === undefined ? chat.messages : chat.messages.slice(0, -1);
  const prompt = await chatApi.replyPrompt(session, chatId, { revision, replaceId }, signal);
  const pluginTools = new Set(prompt.pluginTools?.map(({ name }) => name));
  const tools = [...toolDeclarations(enabledTools), ...(prompt.pluginTools ?? [])];
  const history = chatPromptMessages(prompt, messages);
  if (prompt.text) onActivity(chatInstructionActivity(prompt.text));
  prompt.scenes?.forEach((scene, index) => onActivity(chatSceneActivity(scene, index)));
  const savedCalls = messages.flatMap(({ toolCalls }) => toolCalls ?? []);
  const toolCalls: ChatToolCall[] = [];
  const recordedIds = new Set(savedCalls.map(({ id }) => id));
  // A provider can reuse an ID from an inactive variant that is absent from model history.
  const recordPrefix = uniqueToolIds ? `call_${crypto.getRandomValues(new Uint32Array(4)).join('_')}_` : 'call_';
  let nextRecordNumber = 1;
  let presetId: string | undefined;
  let text = '';
  const reasoningBlocks: ChatReasoningBlock[] = [];
  let activeSubagents: readonly ActiveSubagent[] = [];

  for (let round = 0; ; round++) {
    signal.throwIfAborted();
    const separator = text.trim() ? '\n\n' : '';
    let startsParagraph = Boolean(separator);
    let roundReasoning = '';
    const afterToolCallId = toolCalls.at(-1)?.id;
    const textOffset = text.length;
    const request: LlmRequest = {
      presetId, messages: history, stream: true, includeReasoning: true, inputTokenBreakdown: true,
      openingMessage: prompt.openingMessage,
      ...(tools.length && { tools, includeToolDefinitions: true }), toolChoice: presetId && tools.length ? 'auto' : undefined,
    };
    const completion = await recordModelRequest(start, request, (onTools) => streamCompletion(session, request, signal, ({ type, text: delta }) => {
      if (!delta) return;
      if (type === 'reasoning_delta') {
        onDelta({ type, text: delta, textOffset, afterToolCallId });
        roundReasoning += delta;
      } else {
        onDelta({ type, text: startsParagraph ? separator + delta : delta });
        startsParagraph = false;
      }
    }, onTools), signal, errorCode);
    const completedReasoning = completion.reasoning ?? roundReasoning;
    if (completedReasoning.trim()) {
      reasoningBlocks.push({ text: completedReasoning.toWellFormed(), textOffset, ...(afterToolCallId && { afterToolCallId }) });
    }
    const { text: roundText, calls } = readToolTurn(completion.message.parts);
    const textStart = text.length + (roundText ? separator.length : 0);
    if (roundText) text += separator + roundText;
    onContent(text, [...toolCalls], [...reasoningBlocks]);

    if (completion.finishReason === 'length') throw new ApiError(422, 'response_length');
    if (!tools || !calls.length) {
      if (roundText.trim()) {
        const { provider, model } = completion;
        return { text, replyContext: prompt.replyContext && { ...prompt.replyContext, model: { provider, model } } };
      }
      throw new ApiError(422, completion.finishReason === 'content_filter' ? 'response_blocked' : 'response_empty');
    }
    if (round === maxToolRounds) throw new ApiError(422, 'tool_round_limit');

    signal.throwIfAborted();
    if (typeof completion.presetId !== 'string') throw new ApiError(502, 'invalid_response');
    presetId ??= completion.presetId;
    const recordedCalls = [...savedCalls, ...toolCalls];
    const delegateTask = createSubagentBatch(recordedCalls, async (request, signal, id) => {
      const agent = start('agent', {
        task: request.task, callId: id,
        ...(request.agentId && { savedAgentId: request.agentId, ...(request.name && { instanceName: request.name }) }),
      }, request.name);
      const nestedEntries = new Map<string, ChatActivityEntry>();
      activeSubagents = [...activeSubagents, { id, name: request.name }];
      onSubagentActivity(activeSubagents);
      try {
        const result = await requestSubagent(session, { ...request, chatId }, signal, (entry) => {
          const nested = { ...entry, id: `${agent.id}/${entry.id}`, agentId: agent.id };
          nestedEntries.set(nested.id, nested);
          onActivity(nested);
        });
        // Non-streaming delegation also returns its completed tool calls.
        if (!nestedEntries.size) {
          for (const [index, call] of (result.toolCalls ?? []).entries()) {
            onActivity({
              id: `${agent.id}/${index + 1}`, agentId: agent.id, kind: 'tool', time: Date.now(), name: call.name,
              status: call.isError ? 'failed' : 'completed', details: { arguments: call.arguments, result: call.result },
            });
          }
        }
        for (const entry of nestedEntries.values()) {
          if (entry.status === 'running') onActivity({ ...entry, status: result.isError ? 'failed' : 'completed' });
        }
        agent.finish(result.isError ? 'failed' : 'completed', { result: result.result }, readSubagentResultName(result.result));
        return result;
      } finally {
        activeSubagents = activeSubagents.filter((agent) => agent.id !== id);
        onSubagentActivity(activeSubagents);
      }
    });
    const results = await Promise.all(calls.map(async ({ call, textOffset }) => {
      let recordId = uniqueToolIds ? `${recordPrefix}${nextRecordNumber++}` : call.id;
      while (recordedIds.has(recordId)) recordId = `${recordPrefix}${nextRecordNumber++}`;
      recordedIds.add(recordId);
      const tool = start('tool', { arguments: call.arguments, ...(call.name === 'subagent' && { callId: recordId }) }, call.name);
      const { entry, message } = pluginTools.has(call.name) ? await requestPluginTool(session, chatId, call, recordId, signal)
        : await runToolCall(call, enabledTools, { signal, id: recordId, history: recordedCalls, delegateTask });
      tool.finish(entry.isError ? 'failed' : 'completed', {
        result: entry.result, ...(message.content !== entry.result && { modelResult: message.content }),
      });
      return { entry: { ...entry, textOffset: textStart + textOffset }, message };
    }));
    signal.throwIfAborted();
    toolCalls.push(...results.map(({ entry }) => entry));
    onContent(text, [...toolCalls], [...reasoningBlocks]);
    history.push(completion.message, ...results.map(({ message }) => message));
  }
}

async function requestPluginTool(session: ActiveSession, chatId: string, call: LlmToolCall, recordId: string, signal: AbortSignal): Promise<PluginToolCallResponse> {
  const { id, name, arguments: args } = call;
  try {
    return await sessionRequest<PluginToolCallResponse>(session, '/server-plugins/tool-calls', { method: 'POST', signal, timeoutMs: 35_000,
      body: { chatId, id, name, recordId, arguments: args } satisfies PluginToolCallRequest });
  } catch (error) {
    signal.throwIfAborted();
    session.signal.throwIfAborted();
    if (error instanceof ApiError && error.status === 401) throw error;
    const result = 'Plugin tool unavailable.';
    return { entry: { id: recordId, name, arguments: args, result, isError: true },
      message: { role: 'tool', callId: id, content: result, isError: true } };
  }
}

async function requestSubagent(
  session: ActiveSession, body: DelegateTaskApiRequest, signal: AbortSignal, onActivity: (entry: ChatActivityEntry) => void,
): Promise<DelegateTaskResult> {
  try {
    const response = await sessionResponse(session, '/llm/delegate', {
      method: 'POST', body, signal, accept: 'text/event-stream', timeoutMs: 130_000,
    });
    if (mediaType(response) === 'application/json') return await response.json() as DelegateTaskResult;
    return await readStream(response, (event) => {
      if (event.type === 'activity') onActivity(event.entry);
      if (event.type === 'done' && 'result' in event) return event.result;
    });
  } catch (error) {
    signal.throwIfAborted();
    session.signal.throwIfAborted();
    return { result: `Subagent request failed (${errorCode(error)}).`, isError: true };
  }
}

function readToolTurn(parts: LlmAssistantPart[]) {
  let text = '';
  const calls: { call: LlmToolCall; textOffset: number }[] = [];
  for (const part of parts) {
    if (part?.type === 'text' && typeof part.text === 'string') text += part.text;
    else if (part?.type === 'toolCall') calls.push({ call: part, textOffset: text.length });
  }
  return { text, calls };
}

async function streamCompletion(
  session: ActiveSession, body: LlmRequest, signal: AbortSignal, onDelta: (delta: LlmTextDelta) => void,
  onTools: (tools: LlmTool[]) => void,
): Promise<LlmCompletion> {
  const response = await sessionResponse(session, '/llm/generate', {
    method: 'POST', body, signal, accept: 'text/event-stream', timeoutMs: 130_000,
  });
  return readStream(response, (event) => {
    if ((event.type === 'text_delta' || event.type === 'reasoning_delta') && typeof event.text === 'string') onDelta(event);
    if (event.type === 'tool_definitions' && Array.isArray(event.tools)) onTools(event.tools);
    if (event.type === 'done' && 'completion' in event && Array.isArray(event.completion?.message?.parts)) return event.completion;
  });
}

function mediaType(response: Response) {
  return response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
}

async function readStream<T>(response: Response, consume: (event: LlmEvent | DelegateTaskEvent) => T | undefined): Promise<T> {
  if (!response.body || mediaType(response) !== 'text/event-stream') {
    void response.body?.cancel().catch(() => undefined);
    throw new ApiError(502, 'invalid_response');
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) throw new ApiError(502, 'stream_interrupted');
      pending += value;
      while (true) {
        const boundary = /\r?\n\r?\n/.exec(pending);
        if (!boundary) break;
        const event = readEvent(pending.slice(0, boundary.index));
        pending = pending.slice(boundary.index + boundary[0].length);
        if (!event) continue;
        if (event.type === 'error') {
          throw new ApiError(502, isLlmErrorCode(event.code) ? event.code : 'invalid_response');
        }
        const result = consume(event);
        if (result !== undefined) return result;
        if (event.type === 'done') throw new ApiError(502, 'invalid_response');
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
