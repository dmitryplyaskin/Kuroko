import type { ChatMessage, ChatSceneContext, ChatSceneState } from '@kuroko/contracts/chat';
import { isLlmErrorCode } from '@kuroko/contracts/errors';
import {
  defaultSceneWorkerTriggers, memoryWorkerTriggers, mergeSceneWorkerTriggers, sceneWorkerBeforeWaitSeconds, workerJobTriggers,
  type ChatWorkersStatus, type MemoryWorkerResult, type SavedWorker, type SceneWorkerResult, type SceneWorkerStatus, type WorkerDraft, type WorkerJobTrigger, type WorkerType,
  type WorkerUpdate,
} from '@kuroko/contracts/workers';
import type { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { createConnectionStore } from '../connection/connectionStore';
import { LlmError } from '../llm/llmErrors';
import type { createLlmService } from '../llm/llmService';
import { createChatMemory, manualMemoryTrigger, memoryWorkerId } from './chatMemory';
import { sceneWorkerDefinition } from './sceneWorker';

type Source = { sourceKey: string; messageCount: number };
type Job = Source & { workerId: string; chatId: string; failures: number; lease: string;
  workerType: WorkerType | typeof manualMemoryTrigger; trigger: WorkerJobTrigger | typeof manualMemoryTrigger };
type SceneJob = Job & { trigger: WorkerJobTrigger };
type Snapshot = Source & { stateJson: string; createdAt: number };
type Settings = Omit<WorkerDraft, 'enabled'> & { id: string; revision: number; enabled: 0 | 1; generation: number };

const snapshotLimit = 8;
const concurrentJobs = 3;
const pollMs = 500;
const timeoutMs = 45_000;
const leaseMs = 60_000;
const retryDelayMs = [5_000, 15_000];

function workerTriggers(type: WorkerType, current = defaultSceneWorkerTriggers, change?: WorkerUpdate['triggers']) {
  const triggers = mergeSceneWorkerTriggers(current, change);
  return type === 'memory' ? { ...triggers, beforeReply: false, beforeRegenerate: false } : triggers;
}

function sourceKeys(history: readonly ChatMessage[], counts: readonly number[]) {
  const keys = new Map<number, string>();
  const wanted = new Set(counts);
  const hash = createHash('sha256');
  for (const [index, message] of history.entries()) {
    const { id, time, role, text, renderedText, author, realmStart } = message;
    hash.update(JSON.stringify([id, time, role, text, renderedText, author?.name, realmStart?.id]));
    const count = index + 1;
    if (wanted.delete(count)) keys.set(count, hash.copy().digest('hex'));
    if (!wanted.size) break;
  }
  return keys;
}

function isSavedReply({ role, text, realmStart }: ChatMessage) {
  return role === 'assistant' && !realmStart && Boolean(text.trim());
}

function target(history: readonly ChatMessage[], trigger: WorkerJobTrigger): Source | undefined {
  const changedHistory = trigger === 'historyEdited' || trigger === 'variantChanged';
  const messageCount = changedHistory ? history.length : history.findLastIndex(isSavedReply) + 1;
  if (!history.slice(0, messageCount).some(({ role }) => role === 'user')) return;
  return { messageCount, sourceKey: sourceKeys(history, [messageCount]).get(messageCount)! };
}

function triggerForSave(history: ChatMessage[], previous: ChatMessage[], replaceId?: number): WorkerJobTrigger | undefined {
  if (replaceId !== undefined) return 'afterRegenerate';
  const count = previous.length;
  if (history.length < count || (count && sourceKeys(history, [count]).get(count) !== sourceKeys(previous, [count]).get(count))) {
    return 'historyEdited';
  }
  if (history.slice(count).some(isSavedReply)) return 'afterReply';
}

export function createWorkerRuntime(db: Database, llm: Pick<ReturnType<typeof createLlmService>, 'generate'>,
  findPreset: ReturnType<typeof createConnectionStore>['find'], signal?: AbortSignal) {
  const columns = `id, name, type, revision, enabled, preset_id AS presetId, generation,
    tracking_mode AS mode, instruction, triggers_json AS triggersJson, automatic_context AS automaticContext`;
  type Row = Omit<Settings, 'triggers' | 'automaticContext'> & { triggersJson: string; automaticContext: number };
  const listByOwner = db.query<Row, [number]>(`SELECT ${columns} FROM workers WHERE user_id = ? AND type IN ('scene', 'memory') ORDER BY rowid`);
  const enabledByOwner = db.query<Row, [number]>(`SELECT ${columns} FROM workers WHERE user_id = ? AND type = 'scene' AND enabled = 1 ORDER BY rowid`);
  const byId = db.query<Row, [number, string]>(`SELECT ${columns} FROM workers WHERE user_id = ? AND type IN ('scene', 'memory') AND id = ?`);
  const createSettings = db.query(`
    INSERT INTO workers (id, user_id, name, type, enabled, preset_id, tracking_mode, instruction, triggers_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const createMemorySettings = db.query(`INSERT INTO workers (id, user_id, name, type, enabled, preset_id, tracking_mode, instruction, triggers_json, automatic_context)
    VALUES (?, ?, ?, 'memory', ?, ?, 'standard', '', ?, ?)
    ON CONFLICT(id) DO UPDATE SET type = excluded.type, name = excluded.name, enabled = excluded.enabled, preset_id = excluded.preset_id,
      triggers_json = excluded.triggers_json, automatic_context = excluded.automatic_context, revision = workers.revision + 1
    WHERE workers.user_id = excluded.user_id AND workers.type = 'memoryReview'`);
  const saveSettings = db.query(`
    UPDATE workers SET name = ?, enabled = ?, preset_id = ?, generation = ?, tracking_mode = ?, instruction = ?,
      triggers_json = ?, automatic_context = ?, revision = revision + 1 WHERE id = ?
  `);
  const dropWorker = db.query("DELETE FROM workers WHERE id = ? AND user_id = ? AND revision = ? AND type = 'scene'");
  const hideMemoryWorker = db.query(`UPDATE workers SET type = 'memoryReview', name = 'Memory review', enabled = 1, preset_id = NULL,
    triggers_json = '{}', automatic_context = 0, revision = revision + 1 WHERE id = ? AND user_id = ? AND revision = ? AND type = 'memory'`);
  const clearWorkerResults = db.query('DELETE FROM worker_results WHERE worker_id = ?');
  const ownedPreset = db.query('SELECT 1 FROM connection_presets WHERE user_id = ? AND id = ?');
  const clearWorkerJobs = db.query('DELETE FROM worker_jobs WHERE worker_id = ?');
  const clearTriggerJobs = db.query(`
    DELETE FROM worker_jobs WHERE worker_id = ? AND job_trigger IN (SELECT value FROM json_each(?))
  `);
  const refreshJobs = db.query(`
    UPDATE worker_jobs SET run_at = ?, lease = NULL, failures = 0 WHERE worker_id = ? AND failure_code IS NULL
  `);
  const retryJobs = db.query(`
    UPDATE worker_jobs SET run_at = ?, failures = 0, failure_code = NULL WHERE worker_id = ? AND failure_code IS NOT NULL
  `);
  const jobCounts = db.query<Pick<SceneWorkerStatus, 'queued' | 'running' | 'failed'>, [string]>(`
    SELECT count(CASE WHEN lease IS NULL AND failure_code IS NULL THEN 1 END) AS queued,
      count(CASE WHEN lease IS NOT NULL THEN 1 END) AS running, count(failure_code) AS failed
    FROM worker_jobs WHERE worker_id = ?
  `);
  const lastError = db.query<{ code: string }, [string]>(`
    SELECT failure_code AS code FROM worker_jobs WHERE worker_id = ? AND failure_code IS NOT NULL
    ORDER BY run_at DESC, chat_id LIMIT 1
  `);
  const lastCompleted = db.query<{ time: number | null }, [string, string]>(`
    SELECT max(created_at) AS time FROM worker_results WHERE worker_id = ? AND instruction_key = ?
  `);
  const recent = db.query<Omit<SceneWorkerResult, 'state'> & { stateJson: string }, [string, string]>(`
    SELECT chat.id AS chatId, coalesce(chat.custom_title, chat.title) AS chatTitle,
      result.created_at AS createdAt, result.state_json AS stateJson
    FROM worker_results AS result JOIN chats AS chat ON chat.id = result.chat_id
    WHERE result.worker_id = ? AND result.instruction_key = ? AND NOT EXISTS (
      SELECT 1 FROM worker_results AS newer WHERE newer.worker_id = result.worker_id AND newer.chat_id = result.chat_id
      AND newer.instruction_key = result.instruction_key AND (newer.created_at, newer.rowid) > (result.created_at, result.rowid)
    )
    ORDER BY result.created_at DESC, result.rowid DESC LIMIT 5
  `);
  const enqueue = db.query(`
    INSERT INTO worker_jobs (worker_id, chat_id, source_key, message_count, run_at, job_trigger) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(worker_id, chat_id) DO UPDATE SET source_key = excluded.source_key, message_count = excluded.message_count,
      run_at = excluded.run_at, lease = NULL, failures = 0, failure_code = NULL, job_trigger = excluded.job_trigger
    WHERE source_key <> excluded.source_key OR job_trigger <> excluded.job_trigger
  `);
  const waiting = db.query(`
    SELECT 1 FROM worker_jobs WHERE worker_id = ? AND chat_id = ? AND source_key = ? AND failures = 0 AND failure_code IS NULL
  `);
  const clear = db.query('DELETE FROM worker_jobs WHERE worker_id = ? AND chat_id = ?');
  const due = db.query<{ workerId: string; chatId: string }, [number, number]>(`
    SELECT job.worker_id AS workerId, job.chat_id AS chatId FROM worker_jobs AS job
    JOIN workers AS worker ON worker.id = job.worker_id
      AND (worker.enabled = 1 OR (worker.type = 'memory' AND job.job_trigger = '${manualMemoryTrigger}'))
    WHERE job.run_at <= ? AND job.failure_code IS NULL ORDER BY job.run_at, job.worker_id, job.chat_id LIMIT ?
  `);
  const claim = db.query<Job, [string, number, string, string, number]>(`
    UPDATE worker_jobs SET lease = ?, run_at = ? WHERE worker_id = ? AND chat_id = ? AND run_at <= ? AND failure_code IS NULL
    RETURNING worker_id AS workerId, chat_id AS chatId, source_key AS sourceKey, message_count AS messageCount,
      failures, lease, job_trigger AS "trigger", (SELECT type FROM workers WHERE id = worker_jobs.worker_id) AS workerType
  `);
  const finish = db.query('DELETE FROM worker_jobs WHERE worker_id = ? AND chat_id = ? AND lease = ?');
  const retry = db.query('UPDATE worker_jobs SET run_at = ?, failures = ?, lease = NULL WHERE worker_id = ? AND chat_id = ? AND lease = ?');
  const existingLease = db.query('SELECT 1 FROM worker_jobs WHERE worker_id = ? AND chat_id = ? AND source_key = ? AND lease = ?');
  const memory = createChatMemory(db, llm.generate, findPreset, {
    enqueue: (workerId, chatId, reviewId, trigger) => { enqueue.run(workerId, chatId, reviewId, 0, Date.now(), trigger); },
    finish: ({ workerId, chatId, lease }) => { finish.run(workerId, chatId, lease); },
    advance: ({ workerId, chatId, lease }) => { retry.run(Date.now(), 0, workerId, chatId, lease); },
    hasLease: ({ workerId, chatId, sourceKey, lease }) => Boolean(existingLease.get(workerId, chatId, sourceKey, lease)),
    record: ({ workerId, chatId, sourceKey }, messageCount, proposed) => {
      insert.run(workerId, chatId, sourceKey, messageCount, Date.now(), JSON.stringify({ proposed }), manualMemoryTrigger);
      prune.run(workerId, chatId, snapshotLimit);
    },
  });
  const fail = db.query('UPDATE worker_jobs SET run_at = ?, failure_code = ?, lease = NULL WHERE worker_id = ? AND chat_id = ? AND lease = ?');
  const findChat = db.query<{ userId: number; createdAt: number; history: string }, [string]>(`
    SELECT user_id AS userId, created_at AS createdAt, messages_json AS history FROM chats WHERE id = ?
  `);
  const ownedChat = db.query('SELECT 1 FROM chats WHERE user_id = ? AND id = ?');
  const chatOwner = db.query<{ userId: number }, [string]>('SELECT user_id AS userId FROM chats WHERE id = ?');
  const chatJob = db.query<{ lease: string | null; error: string | null }, [string, string]>(`
    SELECT lease, failure_code AS error FROM worker_jobs WHERE worker_id = ? AND chat_id = ?
  `);
  const snapshots = db.query<Snapshot, [string, string, string]>(`
    SELECT source_key AS sourceKey, message_count AS messageCount, state_json AS stateJson, created_at AS createdAt
    FROM worker_results WHERE worker_id = ? AND chat_id = ? AND instruction_key = ?
    ORDER BY message_count DESC, created_at DESC
  `);
  const snapshotForSource = db.query<{ instructionKey: string }, [string, string, string]>(`
    SELECT instruction_key AS instructionKey FROM worker_results WHERE worker_id = ? AND chat_id = ? AND source_key = ?
  `);
  const insert = db.query(`
    INSERT INTO worker_results (worker_id, chat_id, source_key, message_count, created_at, state_json, instruction_key)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(worker_id, chat_id, source_key) DO UPDATE SET created_at = excluded.created_at,
      state_json = excluded.state_json, instruction_key = excluded.instruction_key WHERE instruction_key <> excluded.instruction_key
  `);
  const prune = db.query(`
    DELETE FROM worker_results WHERE rowid IN (
      SELECT rowid FROM worker_results WHERE worker_id = ? AND chat_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
    )
  `);

  function settings({ triggersJson, automaticContext, ...config }: Row): Settings {
    const saved = JSON.parse(triggersJson) as NonNullable<WorkerUpdate['triggers']>;
    // Older cards only stored the shared regeneration switch, which defaulted to enabled.
    const legacy = !Object.hasOwn(saved, 'beforeRegenerate') && !Object.hasOwn(saved, 'afterRegenerate');
    const triggers = workerTriggers(config.type, defaultSceneWorkerTriggers, config.type === 'scene' && legacy ? { regenerate: true, ...saved } : saved);
    return { ...config, triggers, ...(config.type === 'memory' && { automaticContext: Boolean(automaticContext) }) };
  }

  function getSettings(userId: number, workerId: string) {
    const row = byId.get(userId, workerId);
    return row ? settings(row) : undefined;
  }

  function latest(workerId: string, chatId: string, history: ChatMessage[], key: string) {
    const candidates = snapshots.all(workerId, chatId, key).filter(({ messageCount }) => messageCount <= history.length);
    if (!candidates.length) return;
    const keys = sourceKeys(history, candidates.map(({ messageCount }) => messageCount));
    return candidates.find(({ sourceKey, messageCount }) => sourceKey === keys.get(messageCount));
  }

  function context(config: Settings, snapshot: Snapshot, history: ChatMessage[]): ChatSceneContext {
    return { workerId: config.id, workerName: config.name, throughMessageId: history[snapshot.messageCount - 1]!.id,
      state: JSON.parse(snapshot.stateJson) as ChatSceneState };
  }

  function matchingHistory(job: Job, history: string) {
    const messages = (JSON.parse(history) as ChatMessage[]).slice(0, job.messageCount);
    if (sourceKeys(messages, [job.messageCount]).get(job.messageCount) === job.sourceKey) return messages;
  }

  const active = new Map<string, { userId: number; workerId: string; chatId: string; controller: AbortController; trigger: Job['trigger'] }>();
  const update = db.transaction((userId: number, id: string, revision: number, change: WorkerUpdate) => {
    const previous = getSettings(userId, id);
    if (!previous) return 'not_found' as const;
    if (previous.revision !== revision) return 'conflict' as const;
    if (change.presetId && !ownedPreset.get(userId, change.presetId)) return 'missing_preset' as const;
    const name = change.name ?? previous.name;
    const enabled = change.enabled ?? Boolean(previous.enabled);
    const presetId = change.presetId === undefined ? previous.presetId : change.presetId;
    const instruction = change.instruction ?? previous.instruction;
    const mode = change.mode ?? previous.mode;
    const memory = previous.type === 'memory';
    const automaticContext = memory && (change.automaticContext ?? previous.automaticContext ?? false);
    if (memory ? mode !== 'standard' || instruction !== '' : !sceneWorkerDefinition.valid({ mode, instruction })) return 'instruction_required' as const;
    const triggers = workerTriggers(previous.type, previous.triggers, change.triggers);
    const blocked = workerJobTriggers.filter((trigger) => (previous.triggers[trigger] && !triggers[trigger]) || (memory && (!enabled || automaticContext)));
    const instructionChanged = mode !== previous.mode || (mode === 'custom' && instruction !== previous.instruction);
    const presetChanged = memory && presetId !== previous.presetId;
    const generation = previous.generation + Number(instructionChanged || enabled !== Boolean(previous.enabled));
    saveSettings.run(name, Number(enabled), presetId, generation, mode, instruction, JSON.stringify(triggers), Number(automaticContext), id);
    if ((!memory && !enabled) || presetChanged) clearWorkerJobs.run(id);
    else {
      if (blocked.length) clearTriggerJobs.run(id, JSON.stringify(blocked));
      if (instructionChanged) refreshJobs.run(Date.now(), id);
    }
    return { memory, enabled, instructionChanged, presetChanged, blocked };
  });

  const remove = db.transaction((userId: number, id: string, revision: number) => {
    if (dropWorker.run(id, userId, revision).changes) return true;
    if (!hideMemoryWorker.run(id, userId, revision).changes) return false;
    clearWorkerJobs.run(id);
    clearWorkerResults.run(id);
    return true;
  });

  const persist = db.transaction((job: SceneJob, userId: number, createdAt: number, generation: number, state: ChatSceneState) => {
    const chat = findChat.get(job.chatId);
    const config = getSettings(userId, job.workerId);
    if (config?.type === 'scene' && config.enabled && config.generation === generation && sceneWorkerDefinition.allows(config.triggers, job.trigger) &&
        chat?.userId === userId && chat.createdAt === createdAt && matchingHistory(job, chat.history)) {
      insert.run(job.workerId, job.chatId, job.sourceKey, job.messageCount, Date.now(), JSON.stringify(state), sceneWorkerDefinition.key(config));
      prune.run(job.workerId, job.chatId, snapshotLimit);
    }
    finish.run(job.workerId, job.chatId, job.lease);
  });

  async function runScene(job: SceneJob, signal: AbortSignal) {
    const chat = findChat.get(job.chatId);
    const history = chat && matchingHistory(job, chat.history);
    const config = chat && getSettings(chat.userId, job.workerId);
    const definition = sceneWorkerDefinition;
    if (!chat || !history || config?.type !== 'scene' || !config.enabled || !definition.allows(config.triggers, job.trigger)) {
      finish.run(job.workerId, job.chatId, job.lease);
      return;
    }
    const key = definition.key(config);
    if (snapshotForSource.get(job.workerId, job.chatId, job.sourceKey)?.instructionKey === key) {
      finish.run(job.workerId, job.chatId, job.lease);
      return;
    }
    const base = latest(job.workerId, job.chatId, history, key);
    const previous = base ? JSON.parse(base.stateJson) as ChatSceneState : null;
    const state = await definition.run(config, history, history.at(-1)?.role === 'user', previous, base?.messageCount ?? 0,
      (request) => llm.generate(chat.userId, request, signal));
    signal.throwIfAborted();
    // An appended reply can supersede the job in the queue while its snapshot is still a valid prefix.
    persist.immediate(job, chat.userId, chat.createdAt, config.generation, state);
  }

  async function run(job: Job, shutdown: AbortSignal) {
    const owner = chatOwner.get(job.chatId);
    if (!owner) return;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    active.set(job.lease, { userId: owner.userId, workerId: job.workerId, chatId: job.chatId, controller, trigger: job.trigger });
    try {
      const requestSignal = AbortSignal.any([shutdown, controller.signal, deadline]);
      if (job.workerType === 'memory' || job.trigger === manualMemoryTrigger) await memory.run(job, requestSignal);
      else await runScene({ ...job, trigger: job.trigger }, requestSignal);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (shutdown.aborted) {
        retry.run(Date.now(), job.failures, job.workerId, job.chatId, job.lease);
        return;
      }
      const code = deadline.aborted ? 'timeout' : error instanceof LlmError ? error.body.code : 'internal_error';
      const needsSettings = code === 'missing_preset' || code === 'missing_key' || code === 'custom_api_address_blocked' || code === 'payload_too_large';
      const backoff = needsSettings ? undefined : retryDelayMs[job.failures];
      if (backoff !== undefined) retry.run(Date.now() + backoff, job.failures + 1, job.workerId, job.chatId, job.lease);
      else fail.run(Date.now(), code, job.workerId, job.chatId, job.lease);
    } finally {
      active.delete(job.lease);
    }
  }

  const queueError = (error: unknown) => console.warn('chat_worker_queue_failed', error);
  let timer: ReturnType<typeof setTimeout>;
  function poll(shutdown: AbortSignal) {
    try {
      for (let slot = active.size; slot < concurrentJobs; slot++) {
        const now = Date.now();
        const running = [...active.values()];
        const next = due.all(now, running.length + 1).find((job) =>
          !running.some(({ workerId, chatId }) => job.workerId === workerId && job.chatId === chatId));
        if (!next) break;
        const job = claim.get(randomUUID(), now + leaseMs, next.workerId, next.chatId, now);
        if (job) void run(job, shutdown).catch(queueError);
      }
    } catch (error) {
      queueError(error);
    } finally {
      if (!shutdown.aborted) timer = setTimeout(poll, pollMs, shutdown).unref();
    }
  }
  if (signal && !signal.aborted) {
    timer = setTimeout(poll, 0, signal).unref();
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  }

  return {
    memory,
    cancelAccount(userId: number) {
      for (const job of active.values()) if (job.userId === userId) job.controller.abort();
    },
    automaticContext(userId: number) {
      const row = byId.get(userId, memoryWorkerId(userId));
      return Boolean(row?.enabled && row.automaticContext);
    },
    statusForChat(userId: number, chatId: string, details: boolean): ChatWorkersStatus | null {
      if (!ownedChat.get(userId, chatId)) return null;
      const rows = listByOwner.all(userId).filter(({ enabled }) => enabled);
      const chat = details && rows.some(({ type }) => type === 'scene') ? findChat.get(chatId) : undefined;
      const history = chat ? JSON.parse(chat.history) as ChatMessage[] : undefined;
      return { workers: rows.map((row) => {
        const { id, name, type } = row;
        const job = chatJob.get(id, chatId);
        const phase = job?.error ? 'failed' : job?.lease ? 'running' : job ? 'queued' : 'idle';
        const error = isLlmErrorCode(job?.error) ? job.error : null;
        if (type === 'memory') return { id, name, type, phase, error };
        if (!history) return { id, name, type, phase, error };
        const config = settings(row);
        const snapshot = latest(id, chatId, history, sceneWorkerDefinition.key(config));
        return { id, name, type, phase, error, snapshot: snapshot ? { ...context(config, snapshot, history), createdAt: snapshot.createdAt } : null };
      }) };
    },
    list(userId: number): SavedWorker[] {
      return listByOwner.all(userId).map((row) => {
        const { generation: _generation, ...config } = settings(row);
        const code = lastError.get(config.id)?.code;
        const key = config.type === 'memory' ? manualMemoryTrigger : sceneWorkerDefinition.key(config);
        const summary = { ...config, enabled: Boolean(config.enabled), ...jobCounts.get(config.id)!,
          lastError: isLlmErrorCode(code) ? code : null, lastCompletedAt: lastCompleted.get(config.id, key)?.time ?? null,
        };
        const results = recent.all(config.id, key);
        if (config.type === 'memory') return { ...summary, type: 'memory', recentResults: results.map(({ stateJson, ...result }) =>
          ({ ...result, proposed: (JSON.parse(stateJson) as Pick<MemoryWorkerResult, 'proposed'>).proposed })) };
        return { ...summary, type: 'scene', recentResults: results.map(({ stateJson, ...result }) => ({ ...result, state: JSON.parse(stateJson) as ChatSceneState })) };
      });
    },
    create(userId: number, type: WorkerType, name: string, change: WorkerUpdate) {
      if (change.presetId && !ownedPreset.get(userId, change.presetId)) return 'missing_preset';
      const mode = change.mode ?? 'standard';
      const instruction = change.instruction ?? '';
      const triggers = JSON.stringify(workerTriggers(type, defaultSceneWorkerTriggers, change.triggers));
      if (type === 'memory') {
        if (mode !== 'standard' || instruction !== '') return 'instruction_required';
        if (!createMemorySettings.run(memoryWorkerId(userId), userId, name, Number(change.enabled ?? false), change.presetId ?? null,
          triggers, Number(change.automaticContext ?? false)).changes) {
          return 'memory_exists';
        }
        return;
      }
      if (!sceneWorkerDefinition.valid({ mode, instruction })) return 'instruction_required';
      createSettings.run(randomUUID(), userId, name, type, Number(change.enabled ?? false), change.presetId ?? null, mode, instruction,
        triggers);
    },
    update(userId: number, id: string, revision: number, change: WorkerUpdate) {
      const result = update.immediate(userId, id, revision, change);
      if (typeof result === 'string') return result;
      for (const job of active.values()) {
        if (job.workerId === id && (result.presetChanged || result.instructionChanged || (!result.memory && !result.enabled) ||
          (job.trigger !== manualMemoryTrigger && result.blocked.includes(job.trigger)))) {
          job.controller.abort();
        }
      }
    },
    remove(userId: number, id: string, revision: number) {
      if (!remove.immediate(userId, id, revision)) return getSettings(userId, id) ? 'conflict' : 'not_found';
      for (const job of active.values()) {
        if (job.workerId === id) job.controller.abort();
      }
    },
    retry(userId: number, id: string) {
      if (!getSettings(userId, id)) return 'not_found';
      retryJobs.run(Date.now(), id);
    },
    schedule(userId: number, chatId: string, history: ChatMessage[], change: WorkerJobTrigger | { previous: ChatMessage[]; replaceId?: number }) {
      const rows = enabledByOwner.all(userId);
      const memoryRow = byId.get(userId, memoryWorkerId(userId));
      if (!rows.length && !memoryRow?.enabled) return;
      const trigger = typeof change === 'string' ? change : triggerForSave(history, change.previous, change.replaceId);
      const modelTextChanged = !trigger && memoryRow?.enabled && typeof change !== 'string' &&
        history.some((message, index) => index < change.previous.length && message.modelText !== change.previous[index]?.modelText);
      const memoryTrigger = memoryWorkerTriggers.find((event) => event === (modelTextChanged ? 'historyEdited' : trigger));
      if (memoryRow?.enabled && !memoryRow.automaticContext && memoryTrigger) memory.schedule(userId, chatId, memoryTrigger);
      if (!trigger) return;
      const source = target(history, trigger);
      for (const row of rows) {
        const config = settings(row);
        const definition = sceneWorkerDefinition;
        if (!definition.allows(config.triggers, trigger)) continue;
        const snapshot = source && snapshotForSource.get(config.id, chatId, source.sourceKey);
        if (!source || snapshot?.instructionKey === definition.key(config)) clear.run(config.id, chatId);
        else enqueue.run(config.id, chatId, source.sourceKey, source.messageCount, Date.now(), trigger);
      }
    },
    async beforeReply(userId: number, chatId: string, history: ChatMessage[], regenerating: boolean, requestSignal: AbortSignal) {
      if (!signal || signal.aborted || requestSignal.aborted || history.at(-1)?.role !== 'user') return;
      const trigger = regenerating ? 'beforeRegenerate' : 'beforeReply';
      const configs = enabledByOwner.all(userId).map(settings).filter((config) => sceneWorkerDefinition.allows(config.triggers, trigger));
      if (!configs.length) return;
      const count = history.length;
      const sourceKey = sourceKeys(history, [count]).get(count)!;
      const queued = configs.filter((config) => snapshotForSource.get(config.id, chatId, sourceKey)?.instructionKey !== sceneWorkerDefinition.key(config));
      if (!queued.length) return;
      for (const { id } of queued) enqueue.run(id, chatId, sourceKey, count, Date.now(), trigger);
      const wait = AbortSignal.any([signal, requestSignal, AbortSignal.timeout(sceneWorkerBeforeWaitSeconds * 1000)]);
      try {
        while (!wait.aborted && queued.some(({ id }) => waiting.get(id, chatId, sourceKey))) await delay(80, undefined, { signal: wait });
      } catch (error) {
        if (!wait.aborted) throw error;
      }
    },
    read(userId: number, chatId: string, history: ChatMessage[]): ChatSceneContext[] {
      return enabledByOwner.all(userId).flatMap((row) => {
        const config = settings(row);
        const snapshot = latest(config.id, chatId, history, sceneWorkerDefinition.key(config));
        return snapshot ? [context(config, snapshot, history)] : [];
      });
    },
  };
}
