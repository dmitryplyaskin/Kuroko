import { isModelId, type ProviderKey } from './connectionSettings';
import { isPresetRevision, type Preset } from './presets';

export const embeddingProviders = ['ollama', 'openrouter'] as const;
export type EmbeddingProvider = (typeof embeddingProviders)[number];
export const defaultEmbeddingModels: Record<EmbeddingProvider, string> = {
  ollama: 'qwen3-embedding:0.6b', openrouter: 'openai/text-embedding-3-small',
};

export type WorldSearchSettings = {
  enabled: boolean;
  provider: EmbeddingProvider;
  model: string;
  keyId: string | null;
  minScore: number | null;
};
export type WorldSearchPreset = Preset & WorldSearchSettings & { revision: number; dimensions: number | null };
export type SaveWorldSearchPreset = WorldSearchSettings & ({ name: string } | { revision: number });
export type WorldSearchSettingsState = {
  activePresetId: string | null;
  presets: WorldSearchPreset[];
  keys: Pick<ProviderKey, 'id' | 'name'>[];
  index: { ready: number; total: number };
};
export type WorldSearchConnectionCheck = { dimensions: number };

export type WorldIndexModel = { profile: string; provider: EmbeddingProvider; model: string };
export type StoredWorldIndex = {
  profile: string;
  model: Pick<WorldIndexModel, 'provider' | 'model'> | null;
  status: 'ready' | 'stale' | 'incomplete';
};
export type WorldIndexStatus = {
  state: 'ready' | 'missing' | 'stale' | 'different';
  model: WorldIndexModel;
  canBuild: boolean;
  selection: 'world' | 'default';
  defaultModel: Pick<WorldIndexModel, 'provider' | 'model'>;
  target: WorldIndexModel | null;
  available: WorldIndexModel[];
  job?: { status: 'queued' | 'indexing' | 'failed'; model: WorldIndexModel; done: number; total: number };
};
export type WorldIndexState = (WorldIndexStatus | { state: 'disabled' } | { state: 'empty' }) & {
  revision: number;
  stored: StoredWorldIndex[];
  removal?: { profile: string; status: 'pending' | 'failed' };
};
export type WorldIndexAction = { action: 'build' | 'use' | 'delete'; profile: string; revision: number }
  | { action: 'use-default'; revision: number }
  | { action: 'cancel' };

export function readWorldIndexAction(value: unknown): WorldIndexAction | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { action, profile, revision } = value as Record<string, unknown>;
  if (action === 'cancel') return { action };
  if (action === 'use-default' && isPresetRevision(revision)) return { action, revision };
  if ((action === 'build' || action === 'use' || action === 'delete') && typeof profile === 'string' &&
    /^zvec:world_[\da-f]{20}$/.test(profile) && isPresetRevision(revision)) return { action, profile, revision };
}

export const defaultWorldSearchSettings: WorldSearchSettings = {
  enabled: false, provider: 'ollama', model: defaultEmbeddingModels.ollama, keyId: null, minScore: null,
};

export function isEmbeddingProvider(value: unknown): value is EmbeddingProvider {
  return embeddingProviders.some((provider) => provider === value);
}

export function readWorldSearchSettings(value: unknown): WorldSearchSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { enabled, provider, model, keyId, minScore } = value as Record<string, unknown>;
  if (typeof enabled !== 'boolean' || !isEmbeddingProvider(provider) || !isModelId(model) ||
    (keyId !== null && (typeof keyId !== 'string' || !/^[a-f\d-]{32,36}$/i.test(keyId))) ||
    (minScore !== null && (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < -1 || minScore > 1))) return;
  return { enabled, provider, model, keyId: provider === 'openrouter' ? keyId : null, minScore };
}
