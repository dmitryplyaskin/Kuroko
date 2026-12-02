import type { LlmErrorCode } from './errors';

export type ChatMemoryEvidence = { messageId: number; version: string; quote: string };
export type ChatMemoryFactState = 'active' | 'stale' | 'archived' | 'conflict';
export type ChatMemoryFact = { id: string; text: string; evidence: ChatMemoryEvidence[]; state: ChatMemoryFactState };

export const chatMemoryOperations = ['add', 'supersede', 'archive', 'merge', 'flagConflict'] as const;
export type ChatMemoryOperation = (typeof chatMemoryOperations)[number];
export type ChatMemoryProposal = {
  id: string;
  op: ChatMemoryOperation;
  text: string;
  targets: string[];
  evidence: ChatMemoryEvidence[];
};

export type ChatMemoryReview = {
  id: string;
  phase: 'queued' | 'running' | 'ready' | 'failed' | 'stale';
  proposals: ChatMemoryProposal[];
  applied: number;
  error: LlmErrorCode | null;
};
export type ChatMemory = { revision: number; facts: ChatMemoryFact[]; review: ChatMemoryReview | null };
export type ApplyChatMemoryReview = { reviewId: string; revision: number; proposalIds: string[] };
