import type { ChatSceneContext, ChatSceneState } from './chat';
import { isConnectionPresetId, type ConnectionPreset } from './connectionSettings';
import type { LlmErrorCode } from './errors';

export const sceneWorkerInstructionLimit = 4000;
export const sceneWorkerBeforeWaitSeconds = 8;
export const defaultSceneWorkerTriggers = {
  beforeReply: false, afterReply: true, regenerate: true, variantChanged: true, historyEdited: true,
};

export type SceneWorkerTriggers = typeof defaultSceneWorkerTriggers;
export type SceneTrackingMode = 'standard' | 'custom';
export type SceneWorkerSettings = { enabled: boolean; presetId: string | null; mode: SceneTrackingMode; instruction: string; triggers: SceneWorkerTriggers };
export type SceneWorkerUpdate = Partial<Omit<SceneWorkerSettings, 'triggers'>> & { triggers?: Partial<SceneWorkerTriggers> };
export type SceneWorkerStatus = {
  queued: number;
  running: number;
  failed: number;
  lastError: LlmErrorCode | null;
  lastCompletedAt: number | null;
};
export type WorkersState = {
  scene: SceneWorkerSettings & SceneWorkerStatus;
  recentSceneResults: SceneWorkerResult[];
  activePresetId: string | null;
  presets: Pick<ConnectionPreset, 'id' | 'name' | 'model'>[];
};
export type SceneWorkerResult = { chatId: string; chatTitle: string; createdAt: number; state: ChatSceneState };
export type ChatWorkerPhase = 'idle' | 'queued' | 'running' | 'failed';
export type ChatSceneWorkerStatus = {
  id: 'scene';
  phase: ChatWorkerPhase;
  error: LlmErrorCode | null;
  snapshot?: (ChatSceneContext & { createdAt: number }) | null;
};
export type ChatWorkersStatus = { workers: ChatSceneWorkerStatus[] };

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
    if (!entries.length || !entries.every(([name, value]) => Object.hasOwn(defaultSceneWorkerTriggers, name) && typeof value === 'boolean')) return;
  }
  return { enabled, presetId, mode, instruction: instruction?.trim(), triggers: triggers as SceneWorkerUpdate['triggers'] };
}
