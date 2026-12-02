import type { ApplyChatMemoryReview } from '@kuroko/contracts/chatMemory';
import { errorBody, type ApiErrorCode } from '@kuroko/contracts/errors';
import { Router, type Response } from 'express';
import { record } from '../llm/json';
import type { createChatMemory } from './chatMemory';
import { memoryProposalLimit } from './memoryReviewModel';

function isId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);
}

function readApply(value: unknown): ApplyChatMemoryReview | undefined {
  const { reviewId, revision, proposalIds } = record(value) ?? {};
  if (!isId(reviewId) || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(proposalIds) || !proposalIds.length ||
    proposalIds.length > memoryProposalLimit || !proposalIds.every(isId) || new Set(proposalIds).size !== proposalIds.length) return;
  return { reviewId, revision, proposalIds };
}

function respondError(response: Response, code: ApiErrorCode) {
  const status = code === 'chat_not_found' ? 404 : code === 'chat_memory_conflict' || code === 'chat_memory_full' ? 409
    : code === 'chat_memory_too_large' ? 413 : code === 'server_error' ? 503 : 400;
  response.status(status).json(errorBody(code));
}

export function createChatMemoryRouter(memory: ReturnType<typeof createChatMemory>, available?: AbortSignal) {
  const router = Router({ mergeParams: true });
  router.get<{ chatId: string }>('/', (request, response) => {
    const memoryState = memory.read(response.locals.user.id, request.params.chatId);
    if (memoryState) response.json(memoryState);
    else respondError(response, 'chat_not_found');
  });
  router.post<{ chatId: string }>('/review', (request, response) => {
    if (!available || available.aborted) { respondError(response, 'server_error'); return; }
    const userId: number = response.locals.user.id;
    const result = memory.start(userId, request.params.chatId);
    if (typeof result === 'string') respondError(response, result);
    else response.status(202).json(result);
  });
  router.post<{ chatId: string }>('/apply', (request, response) => {
    const input = readApply(request.body);
    if (!input) { respondError(response, 'invalid_request'); return; }
    const result = memory.apply(response.locals.user.id, request.params.chatId, input);
    if (typeof result === 'string') respondError(response, result);
    else response.json(result);
  });
  return router;
}
