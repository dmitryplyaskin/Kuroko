import type { Preset } from './presets';
import {
  openRouterReasoningFields, providerSamplingFields, reasoningEfforts, samplingParameters, thinkingModes, verbosityLevels,
  type OpenRouterReasoning, type ReasoningEffort, type SamplingField, type ThinkingMode, type Verbosity,
} from './generationSettings';

export const providers = {
  openai: { label: 'OpenAI', temperatureMax: 2 },
  openrouter: { label: 'OpenRouter', temperatureMax: 2 },
  anthropic: { label: 'Anthropic', temperatureMax: 1 },
  gemini: { label: 'Google Gemini', temperatureMax: 2 },
  custom: { label: 'Custom API', temperatureMax: 2 },
} as const;

export type Provider = keyof typeof providers;
export type ConnectionParameters = {
  contextTokens: number | null;
  responseTokens: number | null;
  temperature: number | null;
  topP: number | null;
  topK: number | null;
  thinkingBudget?: number | null;
  reasoningEffort?: ReasoningEffort | null;
  thinkingMode?: ThinkingMode | null;
  verbosity?: Verbosity | null;
} & Partial<Record<Exclude<SamplingField, 'temperature' | 'topP' | 'topK'>, number | null>>;

export type ConnectionSettings = ConnectionParameters & {
  model: string;
  baseUrl?: string;
  openrouterProvider?: string;
  tokenizerRepo?: string;
};

export type SaveConnectionPreset = { name: string; provider: Provider; settings: ConnectionSettings; keyId: string | null };
export type UpdateConnectionPreset = Omit<SaveConnectionPreset, 'name'> & { revision: number };
export type ConnectionPreset = ConnectionSettings & Preset & Pick<UpdateConnectionPreset, 'provider' | 'keyId' | 'revision'>;
export type ProviderKey = { id: string; name: string; provider: Provider; origin?: string | null };
export type CreateProviderKey = { name: string; apiKey: string; origin?: string };
export type ConfirmProviderKeyOrigin = { origin: string; currentPassword: string };
export type ConnectionState = {
  activePresetId: string | null;
  presets: ConnectionPreset[];
  keys: ProviderKey[];
};

export function isConnectionPresetId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d-]{32,36}$/i.test(value);
}
export type ProviderModel = {
  id: string; inputLimit?: number; outputLimit?: number; contextLimit?: number;
  supportedParameters?: string[]; reasoning?: OpenRouterReasoning; supportsTopK?: boolean;
};
export type OpenRouterEndpoint = { tag: string; name: string; supportedParameters?: string[] };
export const customUrlLimit = 2048;

export function readCustomBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > customUrlLimit || /[\p{Cc}\\]/u.test(value)) return;
  const url = URL.parse(value.trim());
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname ||
    url.username || url.password || url.href.includes('?') || url.href.includes('#')) return;
  const base = `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')}/`;
  if (base.length <= customUrlLimit) return base;
}

export function readCustomApiOrigin(value: unknown): string | undefined {
  const baseUrl = readCustomBaseUrl(value);
  return baseUrl ? new URL(baseUrl).origin : undefined;
}

export function customKeyOriginIssue(origin: string | null | undefined, baseUrl: unknown) {
  if (!origin) return 'custom_api_key_origin_required' as const;
  if (readCustomApiOrigin(baseUrl) !== origin) return 'custom_api_key_origin_mismatch' as const;
}

export function isOpenRouterProvider(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && /^[a-z\d][a-z\d._-]*(?:\/[a-z\d][a-z\d._-]*)*$/i.test(value);
}

export const connectionNameLimit = 120;

export function readConnectionName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().normalize();
  if (name.length > 0 && name.length <= connectionNameLimit && name.isWellFormed() && !/[\p{Cc}]/u.test(name)) return name;
}

export const defaultConnectionSettings: ConnectionSettings = {
  model: '', contextTokens: null, responseTokens: null, temperature: null, topP: null, topK: null,
};

export function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && Object.hasOwn(providers, value);
}

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && /^[a-z\d@][a-z\d._:@/-]{0,255}$/i.test(value);
}

export function isTokenizerRepo(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 193 &&
    /^[a-z\d][a-z\d_.-]{0,95}\/[a-z\d][a-z\d_.-]{0,95}$/i.test(value) && !value.includes('..');
}

export function isApiKey(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && /^[!-~]{1,4096}$/.test(value);
}

const tokenRange = { min: 1, max: Number.MAX_SAFE_INTEGER, integer: true };
const probabilityRange = { min: 0, max: 1, integer: false };
const penaltyRange = { min: -2, max: 2, integer: false };
const coreNumericFields = ['contextTokens', 'responseTokens', 'temperature', 'topP', 'topK'] as const;
export const connectionNumericFields = ['contextTokens', 'responseTokens', ...Object.keys(samplingParameters) as SamplingField[], 'thinkingBudget'] as const;
export type ConnectionNumericField = (typeof connectionNumericFields)[number];
export const connectionChoiceFields = { reasoningEffort: reasoningEfforts, thinkingMode: thinkingModes, verbosity: verbosityLevels } as const;

export function connectionParameterRanges(provider: Provider) {
  return {
    contextTokens: tokenRange,
    responseTokens: tokenRange,
    temperature: { min: 0, max: providers[provider].temperatureMax, integer: false },
    topP: probabilityRange,
    topK: { ...tokenRange, min: provider === 'custom' ? -1 : provider === 'openrouter' ? 0 : 1 },
    minP: probabilityRange,
    topA: probabilityRange,
    frequencyPenalty: penaltyRange,
    presencePenalty: penaltyRange,
    repetitionPenalty: { min: provider === 'custom' ? Number.MIN_VALUE : 0, max: 2, integer: false },
    seed: { min: -2_147_483_648, max: 2_147_483_647, integer: true },
    thinkingBudget: { ...tokenRange, min: provider === 'gemini' ? -1 : provider === 'anthropic' ? 1024 : 1 },
  };
}

export function isOptionalConnectionNumber(value: unknown, { min, max, integer }: typeof tokenRange): value is number | null {
  return value === null || (typeof value === 'number' && value >= min && value <= max && (!integer || Number.isSafeInteger(value)));
}

export function isConnectionChoice<Field extends keyof typeof connectionChoiceFields>(field: Field, value: unknown):
  value is (typeof connectionChoiceFields)[Field][number] {
  return (connectionChoiceFields[field] as readonly unknown[]).includes(value);
}

export function isConnectionParameter(name: string, value: unknown, provider?: Provider) {
  const numericField = connectionNumericFields.find((field) => field === name);
  if (numericField) {
    if (!provider) return value === null || typeof value === 'number' && Number.isFinite(value);
    if (!isOptionalConnectionNumber(value, connectionParameterRanges(provider)[numericField])) return false;
    if (value === null) return true;
    if (numericField === 'thinkingBudget') return provider === 'anthropic' || provider === 'gemini' || provider === 'openrouter';
    if (numericField === 'contextTokens' || numericField === 'responseTokens') return true;
    return providerSamplingFields(provider).includes(numericField);
  }
  if (name === 'reasoningEffort') return value === null || isConnectionChoice(name, value);
  if (name === 'thinkingMode') {
    return value === null || isConnectionChoice(name, value) && (!provider ||
      provider === 'anthropic' && value !== 'enabled' ||
      provider === 'openrouter' && (value === 'enabled' || value === 'disabled'));
  }
  if (name === 'verbosity') return value === null || (!provider || ['openai', 'openrouter', 'custom'].includes(provider)) && isConnectionChoice(name, value);
  return false;
}

export function readConnectionSettings(provider: Provider, value: unknown): ConnectionSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const { model, baseUrl, openrouterProvider, tokenizerRepo } = input;
  if (!isModelId(model) || coreNumericFields.some((field) => !isConnectionParameter(field, input[field], provider))) return;
  const fields = [...connectionNumericFields, ...Object.keys(connectionChoiceFields)].filter((field) => input[field] !== undefined);
  if (fields.some((field) => !isConnectionParameter(field, input[field], provider))) return;
  if (provider === 'openrouter' && openRouterReasoningFields.filter((field) => input[field] != null).length > 1) return;
  const settings = { model, ...Object.fromEntries(fields.map((field) => [field, input[field]])) } as ConnectionSettings;
  if (provider === 'custom') {
    const url = readCustomBaseUrl(baseUrl);
    if (!url || (tokenizerRepo !== undefined && !isTokenizerRepo(tokenizerRepo))) return;
    return { ...settings, baseUrl: url, ...(isTokenizerRepo(tokenizerRepo) && { tokenizerRepo }) };
  }
  if (provider === 'openrouter' && openrouterProvider !== undefined) {
    if (!isOpenRouterProvider(openrouterProvider)) return;
    return { ...settings, openrouterProvider };
  }
  return settings;
}
