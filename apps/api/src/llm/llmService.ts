import { isApiKey } from '@kuroko/contracts/connectionSettings';
import { openRouterReasoningFields } from '@kuroko/contracts/generationSettings';
import type { LlmCompletion, LlmEvent, LlmRequest } from '@kuroko/contracts/llm';
import type { createConnectionStore } from '../connection/connectionStore';
import type { ProviderConnections } from '../connection/providerConnections';
import type { ProviderKeyStore } from '../connection/providerKeyStore';
import { LlmError, upstreamError } from './llmErrors';
import { providerAdapters } from './providerAdapters';
import { ProviderOutput, providerBodyByteLimit, readProviderFrames } from './providerResponse';
import { validateParameterOverrides } from './readLlmRequest';
import { beforeAbort, type createTokenCounter } from './tokenCounter';

type StreamOutput = {
  start: () => void;
  emit: (event: Exclude<LlmEvent, { type: 'error' }>, signal: AbortSignal) => Promise<void>;
};

export function createLlmService(
  presets: ReturnType<typeof createConnectionStore>, keys: ProviderKeyStore, connections: ProviderConnections,
  tokenCounter: Pick<ReturnType<typeof createTokenCounter>, 'breakdown'>,
) {
  return {
    async generate(userId: number, request: LlmRequest, clientSignal: AbortSignal, downstream?: StreamOutput, userMessagesThrough?: number): Promise<LlmCompletion> {
      const preset = presets.find(userId, request.presetId);
      if (!preset) throw new LlmError('missing_preset');
      const { id, provider } = preset;
      validateParameterOverrides(provider, request.parameters);
      const auth = preset.keyId ? keys.resolve(userId, provider, preset.keyId, preset.baseUrl) : undefined;
      if (auth?.code && auth.code !== 'provider_key_not_found') throw new LlmError(auth.code);
      const apiKey = auth?.apiKey;
      if ((provider !== 'custom' || preset.keyId) && !isApiKey(apiKey)) throw new LlmError('missing_key');
      if (provider === 'custom' && !preset.baseUrl) throw new LlmError('invalid_request');

      const adapter = providerAdapters[provider];
      const connection = provider === 'custom' ? connections.custom(preset.baseUrl!) : connections[provider];
      const model = provider === 'gemini' ? preset.model.replace(/^models\//, '') : preset.model;
      if (provider === 'gemini' && !/^[a-z\d][a-z\d._-]*$/i.test(model)) throw new LlmError('invalid_request');
      const stream = request.stream ?? false;
      const reasoningDefaults = provider === 'openrouter' && openRouterReasoningFields.some((field) => request.parameters?.[field] != null)
        ? { reasoningEffort: null, thinkingBudget: null, thinkingMode: null }
        : undefined;
      const settings = { ...preset, ...reasoningDefaults, ...request.parameters, model };
      const body = JSON.stringify(adapter.request({
        settings, messages: request.messages, tools: request.tools ?? [], toolChoice: request.toolChoice, stream,
        includeReasoning: request.includeReasoning,
      }));
      if (Buffer.byteLength(body) > providerBodyByteLimit) throw new LlmError('payload_too_large');
      const url = connection.generationUrl(model, stream);
      const timeout = AbortSignal.timeout(120_000);
      const signal = AbortSignal.any([clientSignal, timeout]);
      const output = new ProviderOutput();
      const tokenMessages = request.inputTokenBreakdown ? request.messages.slice(0, userMessagesThrough) : undefined;
      const { openingMessage } = request;
      const estimated = tokenMessages && tokenCounter.breakdown(preset, apiKey ?? '', tokenMessages, signal, { openingMessage }).catch(() => undefined);

      try {
        const upstream = await connection.fetch(url, {
          method: 'POST',
          headers: {
            Accept: stream ? 'text/event-stream' : 'application/json',
            'Content-Type': 'application/json',
            ...connection.headers(apiKey ?? ''),
          },
          body, signal,
        });
        if (!upstream.ok) {
          void upstream.body?.cancel().catch(() => undefined);
          throw upstreamError(upstream.status);
        }

        const mediaType = upstream.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
        const validMedia = stream ? mediaType === 'text/event-stream'
          : mediaType === 'application/json' || mediaType?.endsWith('+json');
        if (!upstream.body || !validMedia) {
          void upstream.body?.cancel().catch(() => undefined);
          throw new LlmError('provider_protocol');
        }
        const frames = readProviderFrames(upstream.body, stream, signal);
        downstream?.start();
        if (downstream && request.includeToolDefinitions && request.tools?.length) {
          await downstream.emit({ type: 'tool_definitions', tools: request.tools }, signal);
        }
        for await (const delta of adapter.read(frames, output, stream)) {
          if (downstream) await downstream.emit(delta, signal);
        }
        const completion = complete(output, id, provider, preset.model, settings.contextTokens);
        if (tokenMessages) {
          if (output.resolvedModel && output.resolvedModel !== preset.model) completion.resolvedModel = output.resolvedModel;
          const wait = AbortSignal.any([signal, AbortSignal.timeout(1200)]);
          const routed = provider === 'openrouter' && (preset.model === 'openrouter/auto' || preset.model === 'openrouter/free');
          const counts = routed && completion.resolvedModel
            ? tokenCounter.breakdown(preset, apiKey ?? '', tokenMessages, wait, { model: completion.resolvedModel, openingMessage })
            : estimated!;
          completion.inputBreakdown = await beforeAbort(counts, wait);
          signal.throwIfAborted();
        }
        if (downstream) {
          for (const part of completion.message.parts) {
            if (part.type === 'toolCall') await downstream.emit({ type: 'tool_call', call: part }, signal);
          }
          await downstream.emit({ type: 'done', completion }, signal);
        }
        return completion;
      } catch (error) {
        if (clientSignal.aborted) throw clientSignal.reason;
        if (timeout.aborted) throw new LlmError('timeout');
        if (error instanceof LlmError) throw error;
        throw new LlmError('provider_unavailable');
      }
    },
  };
}

function complete(output: ProviderOutput, presetId: string, provider: LlmCompletion['provider'], model: string, contextTokens: number | null): LlmCompletion {
  const finish = output.finish;
  if (!finish) throw new LlmError('provider_protocol');
  const canUseTools = finish.reason !== 'length' && finish.reason !== 'content_filter';
  const parts = canUseTools ? output.parts : output.parts.filter((part) => part.type !== 'toolCall');
  const calls = parts.filter((part) => part.type === 'toolCall');
  if ((finish.reason === 'tool_calls' && !calls.length) || new Set(calls.map(({ id }) => id)).size !== calls.length) {
    throw new LlmError('provider_protocol');
  }
  const { usage } = output;
  if (usage && usage.totalTokens === undefined && usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
    usage.totalTokens = usage.inputTokens + usage.outputTokens;
  }
  return {
    presetId, provider, model,
    message: { role: 'assistant', parts, openrouterReasoning: output.openrouterReasoning },
    reasoning: output.reasoningText?.trim() ? output.reasoningText.toWellFormed() : undefined,
    finishReason: calls.length && finish.reason === 'stop' ? 'tool_calls' : finish.reason,
    providerFinishReason: finish.raw,
    usage, contextTokens,
    contextLimitExceeded: contextTokens !== null && usage?.inputTokens !== undefined
      ? usage.inputTokens > contextTokens : undefined,
  };
}
