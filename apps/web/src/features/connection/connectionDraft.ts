import type { ErrorCode } from '../../shared/http/api';
import {
  connectionNumericFields, connectionParameterRanges, defaultConnectionSettings, isModelId, isOptionalConnectionNumber,
  isTokenizerRepo, readConnectionSettings, readCustomBaseUrl,
  type ConnectionNumericField, type ConnectionPreset, type OpenRouterEndpoint, type Provider, type ProviderModel, type SaveConnectionPreset,
} from '@kuroko/contracts/connectionSettings';
import {
  generationCapabilities, isThinkingBudget, type ReasoningEffort, type ThinkingMode, type Verbosity,
} from '@kuroko/contracts/generationSettings';

type NumericValue = number | string;
export type ConnectionDraft = Record<ConnectionNumericField, NumericValue> & {
  provider: Provider; model: string; keyId: string; baseUrl: string; openrouterProvider: string; tokenizerRepo: string;
  reasoningEffort: ReasoningEffort | ''; thinkingMode: ThinkingMode | ''; verbosity: Verbosity | '';
  base?: Pick<ConnectionPreset, 'id' | 'revision'>;
};

export function createDraft(preset?: ConnectionPreset): ConnectionDraft {
  const settings = preset ?? defaultConnectionSettings;
  const numbers = Object.fromEntries(connectionNumericFields.map((field) => [field, settings[field] ?? ''])) as Record<ConnectionNumericField, NumericValue>;
  return {
    ...numbers,
    base: preset && { id: preset.id, revision: preset.revision },
    provider: preset?.provider ?? 'openai',
    model: settings.model,
    keyId: preset?.keyId ?? '',
    baseUrl: settings.baseUrl ?? '',
    tokenizerRepo: settings.tokenizerRepo ?? '',
    openrouterProvider: settings.openrouterProvider ?? '',
    reasoningEffort: settings.reasoningEffort ?? '',
    thinkingMode: settings.thinkingMode ?? '',
    verbosity: settings.verbosity ?? '',
  };
}

export function numericValue(value: NumericValue) {
  return value === '' ? null : Number(value);
}

export function draftGenerationCapabilities(draft: ConnectionDraft, model?: ProviderModel, endpoint?: OpenRouterEndpoint) {
  const capabilities = generationCapabilities(draft.provider, draft.model, draft.reasoningEffort || undefined, {
    supportedParameters: endpoint?.supportedParameters ?? model?.supportedParameters,
    reasoning: endpoint?.supportedParameters && !endpoint.supportedParameters.includes('reasoning') ? undefined : model?.reasoning,
    supportsTopK: model?.supportsTopK,
  });
  const budgetSelected = draft.thinkingBudget !== '' && capabilities.budget;
  const adaptive = draft.thinkingMode === 'adaptive' || draft.thinkingMode === '' && draft.reasoningEffort && capabilities.modes;
  const anthropicThinking = draft.provider === 'anthropic' && (budgetSelected || adaptive);
  return { ...capabilities, samplers: anthropicThinking ? capabilities.samplers.filter((field) => field === 'topP') : capabilities.samplers,
    minTopP: anthropicThinking ? 0.95 : undefined };
}

export function validDraftThinkingBudget(draft: ConnectionDraft, capabilities: ReturnType<typeof draftGenerationCapabilities>) {
  const value = numericValue(draft.thinkingBudget);
  return value === null || !capabilities.budget || isThinkingBudget(value, capabilities.budget) &&
    (draft.provider !== 'anthropic' || value < (numericValue(draft.responseTokens) ?? 4096));
}

export function connectionFieldIssues(draft: ConnectionDraft, capabilities: ReturnType<typeof draftGenerationCapabilities>) {
  const issues = new Map<ConnectionNumericField | 'model' | 'baseUrl' | 'tokenizerRepo', ErrorCode>();
  if (draft.provider === 'custom' && !readCustomBaseUrl(draft.baseUrl)) issues.set('baseUrl', 'custom_api_url_invalid');
  if (!isModelId(draft.model.trim())) issues.set('model', 'model_id_invalid');
  if (draft.provider === 'custom' && draft.tokenizerRepo.trim() && !isTokenizerRepo(draft.tokenizerRepo.trim())) {
    issues.set('tokenizerRepo', 'tokenizer_repo_invalid');
  }
  const ranges = connectionParameterRanges(draft.provider);
  for (const field of ['contextTokens', 'responseTokens', ...capabilities.samplers] as const) {
    const value = numericValue(draft[field]);
    if (!isOptionalConnectionNumber(value, ranges[field]) ||
      (field === 'topP' && value !== null && capabilities.minTopP !== undefined && value < capabilities.minTopP)) {
      issues.set(field, 'preset_settings_invalid');
    }
  }
  if (!validDraftThinkingBudget(draft, capabilities)) issues.set('thinkingBudget', 'preset_settings_invalid');
  return issues;
}

export function validateDraft(draft: ConnectionDraft, keyId: string, model?: ProviderModel, endpoint?: OpenRouterEndpoint):
  { preset: Omit<SaveConnectionPreset, 'name'> } | { code: ErrorCode } {
  const tokenizerRepo = draft.tokenizerRepo.trim() || undefined;
  const capabilities = draftGenerationCapabilities(draft, model, endpoint);
  const code = connectionFieldIssues(draft, capabilities).values().next().value;
  if (code) return { code };

  const numbers = Object.fromEntries(capabilities.samplers.flatMap((field) => {
    const value = numericValue(draft[field]);
    return value === null ? [] : [[field, value]];
  }));

  const settings = readConnectionSettings(draft.provider, {
    model: draft.model.trim(),
    baseUrl: draft.baseUrl,
    tokenizerRepo,
    openrouterProvider: draft.openrouterProvider || undefined,
    contextTokens: numericValue(draft.contextTokens),
    responseTokens: numericValue(draft.responseTokens),
    temperature: null, topP: null, topK: null,
    ...numbers,
    reasoningEffort: draft.reasoningEffort && capabilities.efforts?.includes(draft.reasoningEffort) ? draft.reasoningEffort : undefined,
    thinkingMode: draft.thinkingMode && capabilities.modes?.includes(draft.thinkingMode) ? draft.thinkingMode : undefined,
    thinkingBudget: capabilities.budget ? numericValue(draft.thinkingBudget) ?? undefined : undefined,
    verbosity: capabilities.verbosity && draft.verbosity ? draft.verbosity : undefined,
  });
  if (!settings) return { code: 'preset_settings_invalid' };

  return { preset: { provider: draft.provider, settings, keyId: keyId || null } };
}
