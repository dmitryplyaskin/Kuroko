import type { ChatSceneContext, ChatSceneState } from './chat';
import { isConnectionPresetId, type ConnectionPreset } from './connectionSettings';
import type { LlmErrorCode } from './errors';

export const sceneWorkerInstructionLimit = 4000;
export const sceneWorkerBeforeWaitSeconds = 8;
export const workerJobTriggers = ['beforeReply', 'afterReply', 'beforeRegenerate', 'afterRegenerate', 'variantChanged', 'historyEdited'] as const;
export type WorkerJobTrigger = (typeof workerJobTriggers)[number];
export const memoryWorkerTriggers = ['afterReply', 'afterRegenerate', 'variantChanged', 'historyEdited'] as const satisfies readonly WorkerJobTrigger[];
export type SceneWorkerTriggers = Record<WorkerJobTrigger, boolean>;
export const defaultSceneWorkerTriggers: SceneWorkerTriggers = {
  beforeReply: false, afterReply: true, beforeRegenerate: false, afterRegenerate: true, variantChanged: true, historyEdited: true,
};

type SceneWorkerTriggerUpdate = Partial<SceneWorkerTriggers> & { regenerate?: boolean };
export function mergeSceneWorkerTriggers(current: SceneWorkerTriggers, { regenerate, ...change }: SceneWorkerTriggerUpdate = {}): SceneWorkerTriggers {
  const triggers = { ...current, ...change };
  if (regenerate !== undefined) {
    triggers.beforeRegenerate = regenerate && triggers.beforeReply;
    triggers.afterRegenerate = regenerate && triggers.afterReply;
  }
  return triggers;
}
export const workerTypes = ['scene', 'memory'] as const;
export type WorkerType = (typeof workerTypes)[number];
export const workerNameLimit = 100;
export type SceneTrackingMode = 'standard' | 'custom';
export type SceneWorkerSettings = { enabled: boolean; presetId: string | null; mode: SceneTrackingMode; instruction: string; triggers: SceneWorkerTriggers };
export type SceneWorkerUpdate = Partial<Omit<SceneWorkerSettings, 'triggers'>> & { triggers?: SceneWorkerTriggerUpdate };
export type SceneWorkerStatus = {
  queued: number;
  running: number;
  failed: number;
  lastError: LlmErrorCode | null;
  lastCompletedAt: number | null;
};
export type WorkersState = {
  workers: SavedWorker[];
  activePresetId: string | null;
  presets: Pick<ConnectionPreset, 'id' | 'name' | 'model'>[];
};
export type WorkerDraft = { type: WorkerType; name: string; automaticContext?: boolean } & SceneWorkerSettings;
export type SavedWorker = WorkerDraft & SceneWorkerStatus & { id: string; revision: number } & (
  { type: 'scene'; recentResults: SceneWorkerResult[] } | { type: 'memory'; recentResults: MemoryWorkerResult[] }
);
export type WorkerUpdate = SceneWorkerUpdate & { name?: string; automaticContext?: boolean };
type WorkerResult = { chatId: string; chatTitle: string; createdAt: number };
export type SceneWorkerResult = WorkerResult & { state: ChatSceneState };
export type MemoryWorkerResult = WorkerResult & { proposed: number };
export type ChatWorkerPhase = 'idle' | 'queued' | 'running' | 'failed';
export type ChatWorkerStatus = {
  id: string;
  name: string;
  phase: ChatWorkerPhase;
  error: LlmErrorCode | null;
} & ({ type: 'scene'; snapshot?: (ChatSceneContext & { createdAt: number }) | null } | { type: 'memory' });
export type ChatWorkersStatus = { workers: ChatWorkerStatus[] };

export function readWorkerName(value: unknown) {
  if (typeof value !== 'string' || !value.isWellFormed()) return;
  const name = value.trim();
  if (name && name.length <= workerNameLimit && !/[\r\n]/.test(name)) return name;
}

export function isSceneTrackingMode(value: unknown): value is SceneTrackingMode {
  return value === 'standard' || value === 'custom';
}

export function readSceneWorkerUpdate(value: unknown): SceneWorkerUpdate | undefined {
  if (typeof value !== 'object' || !value || Array.isArray(value)) return;
  const { enabled, presetId, mode, instruction, triggers } = value as Record<string, unknown>;
  if (enabled === undefined && presetId === undefined && mode === undefined && instruction === undefined && triggers === undefined) return;
  if (enabled !== undefined && typeof enabled !== 'boolean') return;
  if (presetId !== undefined && presetId !== null && !isConnectionPresetId(presetId)) return;
  if (mode !== undefined && !isSceneTrackingMode(mode)) return;
  if (instruction !== undefined && (typeof instruction !== 'string' || instruction.length > sceneWorkerInstructionLimit || !instruction.isWellFormed())) return;
  if (triggers !== undefined) {
    if (typeof triggers !== 'object' || !triggers || Array.isArray(triggers)) return;
    const entries = Object.entries(triggers);
    if (!entries.length || !entries.every(([name, value]) =>
      (name === 'regenerate' || Object.hasOwn(defaultSceneWorkerTriggers, name)) && typeof value === 'boolean')) return;
    if (Object.hasOwn(triggers, 'regenerate') && (Object.hasOwn(triggers, 'beforeRegenerate') || Object.hasOwn(triggers, 'afterRegenerate'))) return;
  }
  return { enabled, presetId, mode, instruction: instruction?.trim(), triggers: triggers as SceneWorkerUpdate['triggers'] };
}
