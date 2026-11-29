import type { Provider } from './connectionSettings';

export const reasoningEfforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const thinkingModes = ['adaptive', 'disabled', 'between_tools', 'enabled'] as const;
export const verbosityLevels = ['low', 'medium', 'high'] as const;
export const openRouterReasoningFields = ['reasoningEffort', 'thinkingBudget', 'thinkingMode'] as const;
export type ReasoningEffort = (typeof reasoningEfforts)[number];
export type ThinkingMode = (typeof thinkingModes)[number];
export type Verbosity = (typeof verbosityLevels)[number];

export const samplingParameters = {
  temperature: 'temperature', topP: 'top_p', topK: 'top_k', minP: 'min_p', topA: 'top_a',
  frequencyPenalty: 'frequency_penalty', presencePenalty: 'presence_penalty', repetitionPenalty: 'repetition_penalty', seed: 'seed',
} as const;
export type SamplingField = keyof typeof samplingParameters;

const providerSamplers: Record<Provider, readonly SamplingField[]> = {
  openai: ['temperature', 'topP', 'frequencyPenalty', 'presencePenalty'],
  openrouter: ['temperature', 'topP', 'topK', 'minP', 'topA', 'frequencyPenalty', 'presencePenalty', 'repetitionPenalty', 'seed'],
  anthropic: ['temperature', 'topP', 'topK'],
  gemini: ['temperature', 'topP', 'topK', 'frequencyPenalty', 'presencePenalty', 'seed'],
  custom: ['temperature', 'topP', 'topK', 'minP', 'frequencyPenalty', 'presencePenalty', 'repetitionPenalty', 'seed'],
};

export const providerSamplingFields = (provider: Provider) => providerSamplers[provider];

export type OpenRouterReasoning = { efforts: ReasoningEffort[]; budget?: boolean; toggle?: boolean };
type GenerationMetadata = { supportedParameters?: string[]; reasoning?: OpenRouterReasoning; supportsTopK?: boolean };
type ThinkingBudget = { min: number; max: number; special?: readonly number[] };
type GenerationCapabilities = {
  samplers: readonly SamplingField[];
  efforts?: readonly ReasoningEffort[];
  modes?: readonly ThinkingMode[];
  budget?: ThinkingBudget;
  verbosity?: boolean;
  thoughtSummaries?: boolean;
};

const standardEfforts = ['low', 'medium', 'high'] as const;
const extendedEfforts = [...standardEfforts, 'xhigh', 'max'] as const;
const optionalThinkingModes = ['adaptive', 'disabled'] as const;
const isDatedFamily = (model: string, family: string) => model === family || model.startsWith(`${family}-`);
const isFamily = (model: string, families: string[]) => families.some((family) => isDatedFamily(model, family));

export function generationCapabilities(
  provider: Provider, modelId: string, effort?: ReasoningEffort | null, metadata?: GenerationMetadata,
): GenerationCapabilities {
  const model = modelId.trim().toLowerCase().replace(/^models\//, '');
  const samplers = providerSamplers[provider];
  switch (provider) {
    case 'openrouter': {
      const parameters = metadata?.supportedParameters;
      const supports = (parameter: string) => !parameters || parameters.includes(parameter);
      const reasoning = metadata?.reasoning;
      const hasReasoning = !['openrouter/auto', 'openrouter/free'].includes(model) && (reasoning || supports('reasoning'));
      return {
        samplers: samplers.filter((field) => supports(samplingParameters[field])),
        efforts: hasReasoning ? reasoning?.efforts ?? reasoningEfforts : undefined,
        modes: hasReasoning && (!reasoning || reasoning.toggle && !reasoning.efforts.length) ? ['enabled', 'disabled'] : undefined,
        budget: hasReasoning && (!reasoning || reasoning.budget) ? { min: 1, max: Number.MAX_SAFE_INTEGER } : undefined,
        verbosity: supports('verbosity'),
      };
    }
    case 'custom': return { samplers, efforts: reasoningEfforts, verbosity: true };
    case 'openai': {
      if (/^o[134](?:-|$)/.test(model)) {
        return { samplers: [], efforts: isFamily(model, ['o1-mini', 'o1-preview', 'o3-pro']) ? undefined : standardEfforts };
      }
      if (!/^gpt-[56](?:[.-]|$)/.test(model)) return { samplers };
      if (/-pro(?:-|$)/.test(model)) return { samplers: [] }; // The Pro model IDs use the Responses API.
      if (model.endsWith('-chat-latest')) return { samplers: [] };
      if (/^gpt-6(?:[.-]|$)/.test(model)) {
        const canDisable = isFamily(model, ['gpt-6-luna', 'gpt-6-sol', 'gpt-6.1-terra']);
        return { samplers: canDisable && effort === 'none' ? samplers : [], verbosity: true,
          efforts: canDisable ? ['none', ...extendedEfforts] : extendedEfforts };
      }
      const newest = /^gpt-5\.[6-9](?:-|$)/.test(model);
      const canDisable = newest || /^gpt-5\.[1245](?:-|$)/.test(model);
      const defaultsToNone = /^gpt-5\.[124](?:-|$)/.test(model) && canDisable;
      const canSample = canDisable && (effort ?? (defaultsToNone ? 'none' : undefined)) === 'none';
      const efforts: ReasoningEffort[] = [...standardEfforts];
      if (canDisable) efforts.unshift('none');
      if (/^gpt-5(?:-mini|-nano)?(?:-\d|$)/.test(model)) efforts.unshift('minimal');
      if (/^gpt-5\.[2-9](?:-|$)/.test(model)) efforts.push('xhigh');
      if (newest) efforts.push('max');
      return { samplers: canSample ? samplers : [], efforts, verbosity: true };
    }
    case 'anthropic': {
      const current = /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-5|mythos-preview)(?:-|$)/.test(model);
      const recentOpus = isFamily(model, ['claude-opus-4-7', 'claude-opus-4-8']);
      const firstAdaptive = isFamily(model, ['claude-opus-4-6', 'claude-sonnet-4-6']);
      if (current || recentOpus || firstAdaptive) {
        let modes: readonly ThinkingMode[] = optionalThinkingModes;
        if (isDatedFamily(model, 'claude-sonnet-5-5')) modes = effort === 'xhigh' || effort === 'max' ? ['adaptive'] : ['adaptive', 'between_tools'];
        if (/^claude-(?:fable|mythos)(?:-|$)/.test(model) || isDatedFamily(model, 'claude-opus-5-5') ||
          ((effort === 'xhigh' || effort === 'max') && isFamily(model, ['claude-opus-5', 'claude-haiku-5-5']))) modes = ['adaptive'];
        const efforts = firstAdaptive || isDatedFamily(model, 'claude-mythos-preview') ? [...standardEfforts, 'max'] as const : extendedEfforts;
        return { samplers: firstAdaptive ? samplers : [], efforts, modes };
      }
      const manual = /^claude-(?:(?:opus|sonnet)-4|haiku-4-5|3-7-sonnet)(?:-|$)/.test(model);
      return { samplers, efforts: isDatedFamily(model, 'claude-opus-4-5') ? [...standardEfforts, 'max'] : undefined,
        budget: manual ? { min: 1024, max: Number.MAX_SAFE_INTEGER } : undefined };
    }
    case 'gemini': {
      const textModel = !/-(?:image|tts|live|native-audio)(?:-|$)/.test(model);
      const recent = /^gemini-(?:3\.[6-9]|[4-9])(?:[.-]|$)/.test(model);
      const allowedSamplers = recent ? samplers.filter((field) => !['temperature', 'topP', 'topK'].includes(field))
        : metadata?.supportsTopK === false ? samplers.filter((field) => field !== 'topK') : samplers;
      const settings: GenerationCapabilities = { samplers: allowedSamplers };
      if (!textModel) return settings;
      if (isDatedFamily(model, 'gemini-2.5-pro')) return { ...settings, budget: { min: 128, max: 32_768, special: [-1] }, thoughtSummaries: true };
      if (isDatedFamily(model, 'gemini-2.5-flash-lite')) return { ...settings, budget: { min: 512, max: 24_576, special: [-1, 0] }, thoughtSummaries: true };
      if (isDatedFamily(model, 'gemini-2.5-flash')) return { ...settings, budget: { min: 0, max: 24_576, special: [-1] }, thoughtSummaries: true };
      if (isFamily(model, ['gemini-4-hydrogen', 'gemini-4-neon'])) return { ...settings, efforts: [...standardEfforts, 'xhigh'], thoughtSummaries: true };
      if (isFamily(model, ['gemini-3-flash', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'])) {
        return { ...settings, efforts: ['minimal', ...standardEfforts], thoughtSummaries: true };
      }
      if (isDatedFamily(model, 'gemini-3-pro')) return { ...settings, efforts: ['low', 'high'], thoughtSummaries: true };
      if (/^gemini-(?:[34](?:[.-]|$)|(?:pro|flash|flash-lite)-latest$)/.test(model)) {
        return { ...settings, efforts: standardEfforts, thoughtSummaries: true };
      }
      return settings;
    }
  }
}

export function isThinkingBudget(value: number, range: ThinkingBudget) {
  return Number.isSafeInteger(value) && (range.special?.includes(value) || (value >= range.min && value <= range.max));
}

export function anthropicForbidsForcedTool(model: string) {
  return /^claude-(?:opus-5-5|sonnet-5-5|(?:fable|mythos)-5-[12])(?:-|$)/i.test(model);
}
