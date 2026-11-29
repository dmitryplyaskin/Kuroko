import { isModelId, type ProviderKey } from './connectionSettings';
import { isPresetRevision } from './presets';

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
export type SavedWorldSearchSettings = WorldSearchSettings & { revision: number; dimensions: number | null };
export type UpdateWorldSearchSettings = WorldSearchSettings & { revision: number };
export type WorldSearchSettingsState = {
  settings: SavedWorldSearchSettings;
  keys: Pick<ProviderKey, 'id' | 'name'>[];
  index: { ready: number; total: number };
};
export type WorldSearchConnectionCheck = { dimensions: number };

export const defaultWorldSearchSettings: SavedWorldSearchSettings = {
  enabled: false, provider: 'ollama', model: defaultEmbeddingModels.ollama, keyId: null, minScore: null,
  revision: 0, dimensions: null,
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

export function readWorldSearchUpdate(value: unknown): UpdateWorldSearchSettings | undefined {
  const settings = readWorldSearchSettings(value);
  const revision = (value as { revision?: unknown } | null)?.revision;
  if (settings && isPresetRevision(revision)) return { ...settings, revision };
}
