import { once } from 'node:events';
import { Router, type RequestHandler, type Response } from 'express';
import { readAgentInputValues } from '@kuroko/contracts/agentInputs';
import { isAgentId } from '@kuroko/contracts/agents';
import { errorBody } from '@kuroko/contracts/errors';
import type { LlmEvent } from '@kuroko/contracts/llm';
import {
  delegatedAnswerLimit, readDelegatedTask, readScratchpadText, readSubagentName, readWorldEntryRefs, subagentHistoryLimit, subagentHistoryTextLimit,
  type DelegateTaskApiRequest, type DelegateTaskEvent, type SubagentTurn,
} from '@kuroko/contracts/tools';
import type { createChatStore } from '../chat/chatStore';
import type { createDelegateTask, createSubagentToolDescriptions } from '../tools/delegateTask';
import { record } from './json';
import { PromptTemplateError } from '../instructions/promptTemplate';
import { LlmError } from './llmErrors';
import type { createLlmService } from './llmService';
import { readLlmRequest } from './readLlmRequest';
import type { createTokenCounter } from './tokenCounter';

export function countTextTokens(
  count: ReturnType<typeof createTokenCounter>['countEditorText'], subagentPresetId: (userId: number) => string | null | undefined,
): RequestHandler {
  return async (request, response) => {
    const input = record(request.body);
    if (typeof input?.text !== 'string' || !input.text.isWellFormed() || (input.target !== undefined && input.target !== 'subagent')) {
      response.status(400).json(errorBody('invalid_request'));
      return;
    }
    const { text, target } = input;
    const userId: number = response.locals.user.id;
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    try {
      const presetId = target === 'subagent' ? subagentPresetId(userId) ?? undefined : undefined;
      const result = await count(userId, text, controller.signal, presetId);
      if (!controller.signal.aborted) response.json(result);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      response.off('close', disconnect);
    }
  };
}

function sse<T extends { type: string }>(event: T) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function createEventStream(response: Response) {
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let pending = Promise.resolve();
  return {
    start() {
      response.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
      response.flushHeaders();
      heartbeat = setInterval(() => {
        if (!response.destroyed && !response.writableNeedDrain) response.write(': keep-alive\n\n');
      }, 15_000);
    },
    emit(event: Exclude<LlmEvent | DelegateTaskEvent, { type: 'error' }>, signal: AbortSignal) {
      pending = pending.then(async () => {
        signal.throwIfAborted();
        if (!response.write(sse(event))) await once(response, 'drain', { signal });
      });
      return pending;
    },
    fail(error: LlmError) {
      if (response.writableNeedDrain) response.destroy();
      else response.end(sse({ type: 'error', ...error.body }));
    },
    stop() {
      clearInterval(heartbeat);
    },
  };
}

function readDelegation(value: unknown): DelegateTaskApiRequest | undefined {
  const input = record(value);
  const task = readDelegatedTask(input?.task);
  if (!input || !task) return;
  const name = readSubagentName(input.name);
  const { agentId, chatId } = input;
  if ((input.name !== undefined && !name) || (agentId !== undefined && !isAgentId(agentId))) return;
  if (chatId !== undefined && (typeof chatId !== 'string' || !chatId.trim() || chatId.length > 128 || !chatId.isWellFormed())) return;
  const worldRefs = readWorldEntryRefs(input.worldRefs);
  if (input.worldRefs !== undefined && !worldRefs) return;
  const inputs = readAgentInputValues(input.inputs);
  if (input.inputs !== undefined && !inputs) return;
  const delegation = { task, name, agentId, chatId, worldRefs, inputs };
  if (input.history === undefined) return delegation;
  if ((!name && !agentId) || !Array.isArray(input.history) || input.history.length > subagentHistoryLimit) return;

  const history: SubagentTurn[] = [];
  let size = 0;
  for (const item of input.history as unknown[]) {
    const turn = record(item);
    const previousTask = readDelegatedTask(turn?.task);
    const answer = turn?.answer;
    if (!previousTask || typeof answer !== 'string' || answer.length > delegatedAnswerLimit || !answer.isWellFormed() || !answer.trim()) return;
    size += previousTask.length + answer.length;
    if (size > subagentHistoryTextLimit) return;
    const notes: string[] = [];
    if (turn?.notes !== undefined) {
      if (!Array.isArray(turn.notes)) return;
      for (const value of turn.notes) {
        const note = readScratchpadText(value);
        if (note === undefined) return;
        size += note.length;
        if (size > subagentHistoryTextLimit) return;
        notes.push(note);
      }
    }
    history.push({ task: previousTask, answer, ...(notes.length && { notes }) });
  }
  return { ...delegation, history };
}

export function createLlmRouter(
  llm: ReturnType<typeof createLlmService>, delegateTask: ReturnType<typeof createDelegateTask>,
  describeTools: ReturnType<typeof createSubagentToolDescriptions>,
  findChat: ReturnType<typeof createChatStore>['find'],
) {
  const router = Router();

  router.post('/delegate', async (request, response) => {
    const input = readDelegation(request.body);
    if (!input) {
      response.status(400).json(errorBody('invalid_request'));
      return;
    }
    const userId: number = response.locals.user.id;
    const { chatId, ...task } = input;
    const chat = chatId === undefined ? undefined : findChat(userId, chatId);
    if (chatId !== undefined && !chat) {
      response.status(404).json(errorBody('chat_not_found'));
      return;
    }

    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    const streaming = request.get('Accept') === 'text/event-stream';
    const output = createEventStream(response);
    const deadline = streaming ? AbortSignal.timeout(120_000) : undefined;
    const signal = deadline ? AbortSignal.any([controller.signal, deadline]) : controller.signal;
    try {
      if (streaming) output.start();
      const result = await delegateTask(userId, task, signal,
        streaming ? (entry, activitySignal) => output.emit({ type: 'activity', entry }, activitySignal) : undefined, chat ?? undefined);
      if (controller.signal.aborted) return;
      if (streaming) {
        await output.emit({ type: 'done', result }, signal);
        response.end();
      } else response.json(result);
    } catch (error) {
      if (controller.signal.aborted || response.destroyed) return;
      if (!streaming || !response.headersSent) throw error;
      const failure = deadline?.aborted ? new LlmError('timeout') : error instanceof LlmError ? error : new LlmError('internal_error');
      output.fail(failure);
    } finally {
      output.stop();
      response.off('close', disconnect);
    }
  });

  router.post('/generate', async (request, response) => {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    const output = createEventStream(response);

    try {
      const input = readLlmRequest(request.body);
      const userId: number = response.locals.user.id;
      if (input.tools) input.tools = describeTools(userId, input.tools);
      const completion = await llm.generate(userId, input, controller.signal, input.stream ? output : undefined);
      if (input.stream) {
        if (!controller.signal.aborted) response.end();
      } else {
        response.json(completion);
      }
    } catch (error) {
      if (controller.signal.aborted || response.destroyed) return;
      if (error instanceof PromptTemplateError && !response.headersSent) {
        response.status(422).json(error.body);
        return;
      }
      const failure = error instanceof LlmError ? error : new LlmError('internal_error');
      if (response.headersSent) output.fail(failure);
      else response.status(failure.status).json(failure.body);
    } finally {
      output.stop();
      response.off('close', disconnect);
    }
  });
  return router;
}
