import type { ChatMessage } from '@kuroko/contracts/chat';
import type { ApplyChatMemoryReview, ChatMemory, ChatMemoryFact, ChatMemoryProposal } from '@kuroko/contracts/chatMemory';
import { isLlmErrorCode } from '@kuroko/contracts/errors';
import { memoryWorkerTriggers, type SceneWorkerTriggers } from '@kuroko/contracts/workers';
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { createConnectionStore } from '../connection/connectionStore';
import { LlmError } from '../llm/llmErrors';
import type { createLlmService } from '../llm/llmService';
import {
  extractMemory, memoryChunks, memoryFactLimit, memoryProposalLimit, memoryRequestBudget, memoryTranscript, memoryTranscriptLimit, proposeMemory, type MemoryCandidate,
} from './memoryReviewModel';

export const manualMemoryTrigger = 'memoryReview';
type MemoryTrigger = (typeof memoryWorkerTriggers)[number] | typeof manualMemoryTrigger;
export type MemoryJob = { workerId: string; chatId: string; sourceKey: string; lease: string };
export const memoryWorkerId = (userId: number) => 'memory-review:' + userId;
const reviewBoundaryLimit = 8;
type StoredFact = Omit<ChatMemoryFact, 'state'> & { state: Exclude<ChatMemoryFact['state'], 'stale'> };
type Extraction = { key: string; candidates: MemoryCandidate[] };
type ReviewRow = {
  id: string; memoryRevision: number; sourceKey: string; throughId: number; presetId: string; presetRevision: number | null; cursor: number;
  cutsJson: string;
  candidatesJson: string; proposalsJson: string | null; applied: number;
  proposalCursor: number; draftProposalsJson: string;
};
type Checkpoint = { throughId: number; cutsJson: string; presetId: string; presetRevision: number; batchesJson: string };
type ReviewStep =
  | { kind: 'extract'; batches: Extraction[]; cursor: number }
  | { kind: 'reconcile'; cursor: number; proposals: ChatMemoryProposal[] }
  | { kind: 'complete'; batches: Extraction[]; proposals: ChatMemoryProposal[] };
type Queue = {
  enqueue: (workerId: string, chatId: string, reviewId: string, trigger: MemoryTrigger) => void;
  finish: (job: MemoryJob) => void;
  advance: (job: MemoryJob) => void;
  hasLease: (job: MemoryJob) => boolean;
  record: (job: MemoryJob, messageCount: number, proposed: number) => void;
};

function currentFact(fact: StoredFact, versions: Map<number, string> | undefined): ChatMemoryFact {
  if (fact.state !== 'archived' && !fact.evidence.every(({ messageId, version }) => versions?.get(messageId) === version)) {
    return { ...fact, state: 'stale' };
  }
  return fact;
}

function applyProposals(facts: StoredFact[], proposals: ChatMemoryProposal[], versions: Map<number, string>) {
  const active = new Map(facts.map((fact) => [fact.id, fact]));
  for (const proposal of proposals) {
    const { id, text, targets, op } = proposal;
    const evidence = [...proposal.evidence];
    if (op === 'merge') {
      for (const target of targets) {
        for (const item of active.get(target)!.evidence) {
          if (evidence.length < 6 && versions.get(item.messageId) === item.version &&
            !evidence.some(({ messageId, quote }) => messageId === item.messageId && quote === item.quote)) evidence.push(item);
        }
      }
    }
    if (op === 'archive' || op === 'merge') {
      for (const target of targets) active.set(target, { ...active.get(target)!, state: 'archived' });
    }
    if (op !== 'archive') {
      const factId = op === 'supersede' || op === 'flagConflict' ? targets[0]! : id;
      active.set(factId, { id: factId, text, evidence, state: op === 'flagConflict' ? 'conflict' : 'active' });
    }
  }
  return [...active.values()];
}

export function createChatMemory(db: Database, generate: ReturnType<typeof createLlmService>['generate'],
  findPreset: ReturnType<typeof createConnectionStore>['find'], queue: Queue) {
  const chatByOwner = db.query<{ history: string }, [number, string]>('SELECT messages_json AS history FROM chats WHERE user_id = ? AND id = ?');
  const chatForWorker = db.query<{ userId: number; history: string; configured: number }, [string, string]>(`
    SELECT chat.user_id AS userId, chat.messages_json AS history, worker.type = 'memory' AS configured FROM chats AS chat
    JOIN workers AS worker ON worker.user_id = chat.user_id WHERE worker.id = ? AND chat.id = ? AND worker.type IN ('memoryReview', 'memory')
  `);
  const workerConfig = db.query<{ enabled: number; presetId: string | null; triggersJson: string; automaticContext: number }, [string]>(`
    SELECT enabled, preset_id AS presetId, triggers_json AS triggersJson, automatic_context AS automaticContext FROM workers WHERE id = ? AND type = 'memory'
  `);
  const activePreset = db.query<{ id: string }, [number]>('SELECT id FROM connection_presets WHERE user_id = ? AND active = 1');
  const memoryByChat = db.query<{ revision: number; factsJson: string }, [string]>(
    'SELECT revision, facts_json AS factsJson FROM chat_memories WHERE chat_id = ?');
  const reviewByChat = db.query<ReviewRow, [string]>(`
    SELECT id, memory_revision AS memoryRevision, source_key AS sourceKey, through_id AS throughId, preset_id AS presetId,
      preset_revision AS presetRevision, cuts_json AS cutsJson, cursor, candidates_json AS candidatesJson,
      proposals_json AS proposalsJson, applied, proposal_cursor AS proposalCursor, draft_proposals_json AS draftProposalsJson
    FROM chat_memory_reviews WHERE chat_id = ?
  `);
  const checkpointByChat = db.query<Checkpoint, [string]>(`SELECT through_id AS throughId, cuts_json AS cutsJson,
    preset_id AS presetId, preset_revision AS presetRevision, batches_json AS batchesJson FROM chat_memory_checkpoints WHERE chat_id = ?`);
  const presetByOwner = db.query<{ revision: number }, [number, string]>('SELECT revision FROM connection_presets WHERE user_id = ? AND id = ?');
  const jobByChat = db.query<{ lease: string | null; error: string | null; id: string }, [string, string]>(
    'SELECT lease, failure_code AS error, source_key AS id FROM worker_jobs WHERE worker_id = ? AND chat_id = ?');
  const ensureWorker = db.query(`INSERT INTO workers (id, user_id, name, type, enabled, tracking_mode, instruction, triggers_json)
    VALUES (?, ?, 'Memory review', 'memoryReview', 1, 'standard', '', '{}') ON CONFLICT(id) DO NOTHING`);
  const beginReview = db.query(`INSERT INTO chat_memory_reviews (chat_id, id, memory_revision, source_key, through_id, preset_id, preset_revision, cuts_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET id = excluded.id, memory_revision = excluded.memory_revision,
      source_key = excluded.source_key, through_id = excluded.through_id, preset_id = excluded.preset_id,
      preset_revision = excluded.preset_revision, cuts_json = excluded.cuts_json,
      cursor = 0, candidates_json = '[]', proposals_json = NULL, applied = 0, proposal_cursor = 0, draft_proposals_json = '[]'`);
  const collect = db.query('UPDATE chat_memory_reviews SET cursor = ?, candidates_json = ? WHERE chat_id = ? AND id = ?');
  const collectProposals = db.query('UPDATE chat_memory_reviews SET proposal_cursor = ?, draft_proposals_json = ? WHERE chat_id = ? AND id = ?');
  const complete = db.query(`UPDATE chat_memory_reviews SET proposals_json = ?, candidates_json = '[]', draft_proposals_json = '[]',
    proposal_cursor = 0 WHERE chat_id = ? AND id = ?`);
  const writeCheckpoint = db.query(`INSERT INTO chat_memory_checkpoints (chat_id, through_id, cuts_json, preset_id, preset_revision, batches_json)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(chat_id) DO UPDATE SET through_id = excluded.through_id, cuts_json = excluded.cuts_json,
      preset_id = excluded.preset_id, preset_revision = excluded.preset_revision, batches_json = excluded.batches_json`);
  const writeMemory = db.query(`INSERT INTO chat_memories (chat_id, revision, facts_json) VALUES (?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET revision = excluded.revision, facts_json = excluded.facts_json`);
  const applyReview = db.query('UPDATE chat_memory_reviews SET memory_revision = ?, proposals_json = ?, applied = applied + ? WHERE chat_id = ?');

  function savedMemory(chatId: string) {
    const row = memoryByChat.get(chatId);
    return { revision: row?.revision ?? 0, facts: row ? JSON.parse(row.factsJson) as StoredFact[] : [] };
  }

  function currentPreset(userId: number, review: ReviewRow) {
    return review.presetRevision === null || presetByOwner.get(userId, review.presetId)?.revision === review.presetRevision;
  }

  function read(userId: number, chatId: string): ChatMemory | undefined {
    const chat = chatByOwner.get(userId, chatId);
    if (!chat) return;
    const saved = savedMemory(chatId);
    const review = reviewByChat.get(chatId);
    if (!review && !saved.facts.length) return { ...saved, review: null };
    const history = JSON.parse(chat.history) as ChatMessage[];
    const latest = saved.facts.length ? memoryTranscript(history) : undefined;
    const facts = saved.facts.map((fact) => currentFact(fact, latest?.versions));
    if (!review) return { revision: saved.revision, facts, review: null };
    const job = jobByChat.get(memoryWorkerId(userId), chatId);
    const current = memoryTranscript(history, review.throughId);
    const stale = review.memoryRevision !== saved.revision || current?.key !== review.sourceKey ||
      (review.proposalsJson === null && (!job || !currentPreset(userId, review)));
    const progressing = job?.lease || review.cursor > 0 || review.proposalCursor > 0;
    const phase = stale ? 'stale' : job?.error ? 'failed' : job ? progressing ? 'running' : 'queued' : 'ready';
    const proposals = phase === 'ready' && review.proposalsJson ? JSON.parse(review.proposalsJson) as ChatMemoryProposal[] : [];
    return { revision: saved.revision, facts, review: { id: review.id, phase, proposals, applied: review.applied,
      error: phase === 'failed' && isLlmErrorCode(job?.error) ? job.error : null } };
  }

  function begin(userId: number, chatId: string, trigger: MemoryTrigger, afterId = 0) {
    const workerId = memoryWorkerId(userId);
    const config = workerConfig.get(workerId);
    const automatic = trigger !== manualMemoryTrigger;
    if (automatic && (!config?.enabled || config.automaticContext || !(JSON.parse(config.triggersJson) as SceneWorkerTriggers)[trigger])) return;
    const chat = chatByOwner.get(userId, chatId);
    if (!chat) return 'chat_not_found' as const;
    const history = JSON.parse(chat.history) as ChatMessage[];
    const transcript = memoryTranscript(history);
    if (!transcript) return 'chat_memory_empty' as const;
    if (transcript.throughId <= afterId) return;
    if (transcript.size > memoryTranscriptLimit) return 'chat_memory_too_large' as const;
    const pending = jobByChat.get(workerId, chatId);
    const previous = reviewByChat.get(chatId);
    const saved = savedMemory(chatId);
    const presetId = config?.presetId ?? activePreset.get(userId)?.id;
    const preset = presetId && presetByOwner.get(userId, presetId);
    if (!presetId || !preset) return 'missing_preset' as const;
    if (previous?.memoryRevision === saved.revision) {
      const sameSource = previous.sourceKey === transcript.key;
      const samePreset = previous.presetId === presetId && (previous.presetRevision === null || previous.presetRevision === preset.revision);
      if (pending?.id === previous.id && sameSource && samePreset && (automatic || !pending.error)) return;
      if (automatic && (sameSource || memoryTranscript(history, previous.throughId)?.key === previous.sourceKey)) {
        // A newer reply can wait while a valid review is running or awaiting the player's decision.
        if ((pending && !pending.error && samePreset) || (previous.proposalsJson && previous.proposalsJson !== '[]')) return;
        if (sameSource && samePreset && previous.proposalsJson) return;
      }
    }
    const checkpoint = checkpointByChat.get(chatId);
    // Keep the prior endpoint as a cut so extending the chat leaves completed batches intact.
    const cuts = checkpoint ? [...JSON.parse(checkpoint.cutsJson) as number[], checkpoint.throughId]
      .filter((id) => id < transcript.throughId).slice(-reviewBoundaryLimit) : [];
    const reviewId = randomUUID();
    ensureWorker.run(workerId, userId);
    beginReview.run(chatId, reviewId, saved.revision, transcript.key, transcript.throughId, presetId, preset.revision, JSON.stringify(cuts));
    queue.enqueue(workerId, chatId, reviewId, trigger);
  }

  const start = db.transaction((userId: number, chatId: string) => begin(userId, chatId, manualMemoryTrigger) ?? read(userId, chatId)!);
  const schedule = db.transaction((userId: number, chatId: string, trigger: (typeof memoryWorkerTriggers)[number]) => {
    begin(userId, chatId, trigger);
  });

  const apply = db.transaction((userId: number, chatId: string, input: ApplyChatMemoryReview) => {
    const chat = chatByOwner.get(userId, chatId);
    if (!chat) return 'chat_not_found';
    const review = reviewByChat.get(chatId);
    const saved = savedMemory(chatId);
    if (!review?.proposalsJson || review.id !== input.reviewId || review.memoryRevision !== input.revision || saved.revision !== input.revision) {
      return 'chat_memory_conflict';
    }
    const transcript = memoryTranscript(JSON.parse(chat.history) as ChatMessage[], review.throughId);
    if (transcript?.key !== review.sourceKey) return 'chat_memory_conflict';
    const proposals = JSON.parse(review.proposalsJson) as ChatMemoryProposal[];
    const selectedIds = new Set(input.proposalIds);
    const selected = proposals.filter(({ id }) => selectedIds.has(id));
    if (selected.length !== selectedIds.size) return 'chat_memory_conflict';
    const facts = applyProposals(saved.facts, selected, transcript.versions);
    if (facts.filter(({ state }) => state !== 'archived').length > memoryFactLimit) return 'chat_memory_full';
    const archived = facts.filter(({ state }) => state === 'archived').slice(-memoryFactLimit);
    const remaining = proposals.filter(({ id }) => !selectedIds.has(id));
    writeMemory.run(chatId, saved.revision + 1, JSON.stringify([...facts.filter(({ state }) => state !== 'archived'), ...archived]));
    applyReview.run(saved.revision + 1, JSON.stringify(remaining), selected.length, chatId);
    if (!remaining.length) begin(userId, chatId, 'afterReply', review.throughId);
    return read(userId, chatId)!;
  });

  function activeStep(job: MemoryJob) {
    if (!queue.hasLease(job)) return;
    const review = reviewByChat.get(job.chatId);
    const chat = chatForWorker.get(job.workerId, job.chatId);
    if (!chat || review?.id !== job.sourceKey || !currentPreset(chat.userId, review)) return;
    const saved = savedMemory(job.chatId);
    const transcript = memoryTranscript(JSON.parse(chat.history) as ChatMessage[], review.throughId);
    if (transcript?.key === review.sourceKey && saved.revision === review.memoryRevision) return { review, chat, transcript, saved };
  }

  const persist = db.transaction((job: MemoryJob, step?: ReviewStep) => {
    const current = step && activeStep(job);
    if (step && current) {
      if (step.kind === 'extract') {
        collect.run(step.cursor, JSON.stringify(step.batches), job.chatId, job.sourceKey);
        queue.advance(job);
        return;
      }
      if (step.kind === 'reconcile') {
        collectProposals.run(step.cursor, JSON.stringify(step.proposals), job.chatId, job.sourceKey);
        queue.advance(job);
        return;
      }
      const { review } = current;
      if (review.presetRevision !== null) writeCheckpoint.run(job.chatId, review.throughId, review.cutsJson, review.presetId,
        review.presetRevision, JSON.stringify(step.batches));
      complete.run(JSON.stringify(step.proposals), job.chatId, job.sourceKey);
      if (current.chat.configured) queue.record(job, current.transcript.messages.length, step.proposals.length);
    }
    queue.finish(job);
    if (step?.kind === 'complete' && !step.proposals.length && current) begin(current.chat.userId, job.chatId, 'afterReply', current.review.throughId);
  });

  return {
    read,
    start: start.immediate,
    schedule: schedule.immediate,
    apply: apply.immediate,
    async run(job: MemoryJob, signal: AbortSignal) {
      const current = activeStep(job);
      if (!current) { persist.immediate(job); return; }
      const { review, chat, transcript, saved } = current;
      const preset = findPreset(chat.userId, review.presetId);
      if (!preset) throw new LlmError('missing_preset');
      const fits = memoryRequestBudget(preset);
      const collected = JSON.parse(review.candidatesJson) as Extraction[];
      const checkpoint = checkpointByChat.get(job.chatId);
      const reusable = checkpoint?.presetId === review.presetId && checkpoint.presetRevision === review.presetRevision
        ? JSON.parse(checkpoint.batchesJson) as Extraction[] : [];
      const cached = new Map([...reusable, ...collected].map((batch) => [batch.key, batch]));
      const chunks = memoryChunks(transcript, JSON.parse(review.cutsJson) as number[], fits, cached);
      const batches: Extraction[] = [];
      for (const [index, { key, dialogue }] of chunks.entries()) {
        const existing = cached.get(key);
        if (existing) { batches.push(existing); continue; }
        batches.push({ key, candidates: await extractMemory(generate, chat.userId, review.presetId, transcript, dialogue, signal) });
        signal.throwIfAborted();
        persist.immediate(job, { kind: 'extract', batches, cursor: index + 1 });
        return;
      }
      const candidates = batches.flatMap((batch) => batch.candidates);
      const previous = JSON.parse(review.draftProposalsJson) as ChatMemoryProposal[];
      const { proposals, consumed } = await proposeMemory(generate, chat.userId, review.presetId,
        saved.facts.map((fact) => currentFact(fact, transcript.versions)), candidates.slice(review.proposalCursor), fits, signal);
      signal.throwIfAborted();
      // When a later batch has newer evidence for the same fact, retain just its proposal.
      const targets = new Set(proposals.flatMap(({ targets }) => targets));
      const additions = new Set(proposals.filter(({ op }) => op === 'add').map(({ text }) => text));
      const earlier = previous.filter(({ op, targets: affected, text }) =>
        affected.every((id) => !targets.has(id)) && (op !== 'add' || !additions.has(text)));
      const all = [...earlier, ...proposals].slice(-memoryProposalLimit);
      const cursor = review.proposalCursor + consumed;
      persist.immediate(job, cursor < candidates.length ? { kind: 'reconcile', cursor, proposals: all } : { kind: 'complete', batches, proposals: all });
    },
  };
}
