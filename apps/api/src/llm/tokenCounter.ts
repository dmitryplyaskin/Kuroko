import { getEncoding } from 'js-tiktoken';
import type { ChatActivityTurn, ChatLogTokenBreakdowns, ChatTokenCount } from '@kuroko/contracts/chat';
import { isApiKey, isModelId, isProvider, type ConnectionPreset, type Provider } from '@kuroko/contracts/connectionSettings';
import type { LlmAssistantMessage, LlmInputBreakdown, LlmMessage, LlmTool, TextTokenEstimate } from '@kuroko/contracts/llm';
import type { createConnectionStore } from '../connection/connectionStore';
import type { ProviderConnections } from '../connection/providerConnections';
import type { ProviderKeyStore } from '../connection/providerKeyStore';
import { createOpenRouterTokenizerCatalog } from '../connection/providerModels';
import { createHuggingFaceTokenizers } from './huggingFaceTokenizers';
import { record } from './json';
import { providerAdapters } from './providerAdapters';
import { providerBodyByteLimit, readResponseText, tokenCount } from './providerResponse';

type CountInput = { messages: LlmMessage[]; tools: LlmTool[]; draft?: string; gmMode: boolean };
type ChatBody = { model: string; messages: unknown[]; tools?: unknown[]; reasoning_effort?: string };
type Connection = Pick<ReturnType<ProviderConnections['custom']>, 'fetch' | 'headers'>;
type TextCounter = (text: string) => number | undefined | Promise<number | undefined>;
const unavailable = { kind: 'unavailable' } as const;

const openAiEncodings = new Map<'o200k_base' | 'cl100k_base', ReturnType<typeof getEncoding>>();
function textEncoder(encoding: 'o200k_base' | 'cl100k_base') {
  const tokenizer = openAiEncodings.get(encoding) ?? getEncoding(encoding);
  openAiEncodings.set(encoding, tokenizer);
  return (text: string) => tokenizer.encode(text, [], []).length;
}

function openAiTextCounter(model: string): ((text: string) => number) | undefined {
  const encoding = /^(?:gpt-5(?:[.-]|$)|gpt-4(?:o|\.1|\.5)(?:-|$)|o[134](?:-|$))/.test(model) ? 'o200k_base'
    : /^(?:gpt-4(?:-|$)|gpt-3\.5(?:-|$))/.test(model) ? 'cl100k_base' : undefined;
  if (encoding) return textEncoder(encoding);
}

export function localContextCounter({ provider, model }: Pick<ConnectionPreset, 'provider' | 'model'>) {
  const known = provider === 'openai' || provider === 'openrouter' && model.startsWith('openai/')
    ? openAiTextCounter(model.replace(/^openai\//, '')) : undefined;
  return known ?? textEncoder('o200k_base');
}

export function localPromptBudget(preset: ConnectionPreset, tools: readonly LlmTool[]) {
  const count = localContextCounter(preset);
  const window = preset.contextTokens ?? 16_384;
  const response = preset.responseTokens ?? (preset.provider === 'anthropic' ? 4096 : Math.min(4096, Math.floor(window / 4)));
  const headroom = Math.max(32, Math.ceil(window * 0.05));
  const toolCost = tools.length ? count(JSON.stringify(tools)) : 0;
  const cost = (message: LlmMessage) => 4 + count(message.role === 'assistant'
    ? message.parts.map((part) => part.type === 'text' ? part.text : JSON.stringify(part)).join('\n')
    : typeof message.content === 'string' ? message.content : JSON.stringify(message.content));
  return { cost, available: window - response - headroom - toolCost };
}

export function createTokenCounter(
  presets: ReturnType<typeof createConnectionStore>, keys: ProviderKeyStore, connections: ProviderConnections, cacheDir?: string,
) {
  const findTokenizer = createOpenRouterTokenizerCatalog(connections.openrouter);
  const loadTokenizer = createHuggingFaceTokenizers(cacheDir);
  const keyFor = (userId: number, { provider, keyId, baseUrl }: ConnectionPreset) =>
    keyId ? keys.resolve(userId, provider, keyId, baseUrl).apiKey : undefined;

  async function count(userId: number, input: CountInput, signal: AbortSignal): Promise<ChatTokenCount> {
    const settings = presets.find(userId);
    if (!settings || !input.messages.length) return unavailable;
    const { provider, model, contextTokens } = settings;
    const request = providerAdapters[provider].request({
      settings, messages: input.messages, tools: input.tools, toolChoice: input.gmMode ? 'auto' : undefined,
      stream: false, includeReasoning: !input.gmMode,
    });
    if (Buffer.byteLength(JSON.stringify(request)) > providerBodyByteLimit) return unavailable;
    if (provider === 'openai' || provider === 'openrouter' && model.startsWith('openai/')) {
      const encode = openAiTextCounter(model.replace(/^openai\//, ''));
      if (!encode) return unavailable;
      const chat = request as ChatBody;
      const parts = chat.messages.map((message) => {
        const { content, tool_calls } = record(message) ?? {};
        return 3 + encode(typeof content === 'string' ? content : '') + (tool_calls ? encode(JSON.stringify(tool_calls)) : 0);
      });
      const toolTokens = chat.tools?.length ? encode(JSON.stringify(chat.tools)) : 0;
      return { kind: 'estimate', inputTokens: 3 + parts.reduce((sum, value) => sum + value, toolTokens),
        draftTokens: input.draft === undefined ? undefined : encode(input.draft), contextTokens: contextTokens ?? undefined };
    }
    const apiKey = keyFor(userId, settings);
    const key = isApiKey(apiKey) ? apiKey : '';
    const nativeSignal = AbortSignal.any([signal, AbortSignal.timeout(9_000)]);

    if (provider === 'anthropic' || provider === 'gemini') {
      if (!key) return unavailable;
      const connection = connections[provider];
      const body = request as Record<string, unknown>;
      const { messages, system, tools, thinking, output_config, tool_choice } = body;
      const geminiModel = model.replace(/^models\//, '');
      if (provider === 'gemini' && !/^[a-z\d][a-z\d._-]*$/i.test(geminiModel)) return unavailable;
      const result = provider === 'anthropic'
        ? await postJson(connection, connection.catalogUrl('messages/count_tokens'), key,
          { model, messages, system, tools, thinking, output_config, tool_choice }, nativeSignal)
        : await postJson(connection, connection.catalogUrl(`models/${encodeURIComponent(geminiModel)}:countTokens`), key,
          { generateContentRequest: { model: `models/${geminiModel}`, ...body } }, nativeSignal);
      const inputTokens = tokenCount(provider === 'anthropic' ? result?.input_tokens : result?.totalTokens);
      return inputTokens === undefined ? unavailable : {
        kind: provider === 'anthropic' ? 'estimate' : 'provider', inputTokens, contextTokens: contextTokens ?? undefined,
      };
    }

    const { model: chatModel, messages, tools, reasoning_effort } = request as ChatBody;
    const chat = { model: chatModel, messages, tools, reasoning_effort };
    if (provider === 'custom' && settings.baseUrl && (!settings.keyId || key)) {
      const native = await countCustom(connections.custom(settings.baseUrl), settings.baseUrl, key, chat, nativeSignal).catch(() => undefined);
      if (native) return { ...native, contextTokens: contextTokens ?? native.contextTokens };
    }
    const catalog = provider === 'openrouter' ? await findTokenizer(model) : undefined;
    const repo = provider === 'custom' ? settings.tokenizerRepo : catalog?.repo;
    if (!repo || signal.aborted) return unavailable;
    const tokenizer = await loadTokenizer(repo);
    if (!tokenizer || signal.aborted) return unavailable;
    try {
      return { kind: 'estimate', inputTokens: tokenizer.countChat(chat),
        draftTokens: input.draft === undefined ? undefined : tokenizer.countText(input.draft), contextTokens: contextTokens ?? catalog?.limit };
    } catch {
      return unavailable;
    }
  }

  async function localTextCounter(provider: Provider, model: string, repo?: string): Promise<TextCounter | undefined> {
    if (provider === 'openai' || provider === 'openrouter' && model.startsWith('openai/')) {
      return openAiTextCounter(model.replace(/^openai\//, ''));
    }
    const source = provider === 'openrouter' ? (await findTokenizer(model))?.repo : repo;
    if (source) return (await loadTokenizer(source))?.countText;
  }

  async function textCounter(settings: ConnectionPreset, apiKey: string, signal: AbortSignal, model = settings.model): Promise<TextCounter> {
    const { provider, tokenizerRepo, baseUrl } = settings;
    const local = await localTextCounter(provider, model, tokenizerRepo);
    signal.throwIfAborted();
    const nativeSignal = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
    const modelName = model.replace(/^models\//, '');
    return local ?? (async (text) => {
      if (provider === 'anthropic' && apiKey) {
        const connection = connections.anthropic;
        const result = await postJson(connection, connection.catalogUrl('messages/count_tokens'), apiKey,
          { model, messages: [{ role: 'user', content: text }] }, nativeSignal);
        return tokenCount(result?.input_tokens);
      }
      if (provider === 'gemini' && apiKey && /^[a-z\d][a-z\d._-]*$/i.test(modelName)) {
        const connection = connections.gemini;
        const result = await postJson(connection, connection.catalogUrl(`models/${encodeURIComponent(modelName)}:countTokens`), apiKey,
          { contents: [{ role: 'user', parts: [{ text }] }] }, nativeSignal);
        return tokenCount(result?.totalTokens);
      }
      if (provider === 'custom' && baseUrl) {
        return countCustomText(connections.custom(baseUrl), customCountUrl(baseUrl, 'tokenize'), apiKey, model, text, nativeSignal);
      }
    });
  }

  async function breakdown(settings: ConnectionPreset, apiKey: string, messages: readonly LlmMessage[], signal: AbortSignal,
    { model, openingMessage }: { model?: string; openingMessage?: true } = {},
  ) {
    const users = messages.flatMap((message) => message.role === 'user' ? [message.content] : []);
    const instructions = messages.flatMap((message) => message.role === 'system' ? [message.content] : []).join('\n\n');
    const first = openingMessage ? messages.find(({ role }) => role !== 'system') : undefined;
    const opening = first?.role === 'assistant' ? assistantText(first) : undefined;
    const count = await textCounter(settings, apiKey, signal, model);
    return countSections(count, instructions, users, { opening });
  }

  async function countOpening(userId: number, opening: LlmAssistantMessage, signal: AbortSignal) {
    const settings = presets.find(userId);
    if (!settings) return;
    const apiKey = keyFor(userId, settings);
    if (settings.keyId && !isApiKey(apiKey)) return;
    const count = await beforeAbort(textCounter(settings, apiKey ?? '', signal), signal);
    if (count) return countText(count, assistantText(opening));
  }

  async function countEditorText(userId: number, text: string, signal: AbortSignal, presetId?: string): Promise<TextTokenEstimate> {
    const preset = presets.find(userId, presetId);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(6_000)]);
    const modelCounter = preset && await beforeAbort(localTextCounter(preset.provider, preset.model, preset.tokenizerRepo), deadline);
    signal.throwIfAborted();
    if (modelCounter) {
      try {
        return { tokens: await countEditorChunks(modelCounter, text, signal), source: 'model' };
      } catch {
        signal.throwIfAborted();
      }
    }
    return { tokens: await countEditorChunks(textEncoder('o200k_base'), text, signal), source: 'general' };
  }

  async function archived(turns: ChatActivityTurn[], signal: AbortSignal): Promise<ChatLogTokenBreakdowns> {
    const result: ChatLogTokenBreakdowns = {};
    const models = new Map<string, Promise<TextCounter | undefined>>();
    for (const { promptId, entries } of turns) {
      const instruction = entries.find(({ kind, agentId }) => kind === 'instruction' && !agentId);
      for (const entry of entries) {
        if (signal.aborted) return result;
        const completion = record(entry.details.response);
        const request = record(entry.details.request);
        const provider = completion?.provider;
        const model = completion?.resolvedModel ?? completion?.model;
        if (entry.kind !== 'model' || completion?.inputBreakdown || !completion || !isProvider(provider) ||
          !isModelId(model) || (provider !== 'openai' && provider !== 'openrouter')) continue;
        const text = typeof request?.input === 'string' ? request.input : undefined;
        const system = !entry.agentId && instruction?.details.systemOnly === true &&
          typeof instruction.details.instruction === 'string' ? instruction.details.instruction : undefined;
        if (text === undefined && system === undefined) continue;
        const key = `${provider}:${model}`;
        if (!models.has(key)) models.set(key, localTextCounter(provider, model).catch(() => undefined));
        const counter = await beforeAbort(models.get(key)!, signal);
        if (!counter || signal.aborted) continue;
        const breakdown = await countSections(counter, system, text === undefined ? [] : [text], { includeHistory: false });
        if (breakdown) result[`${promptId}:${entry.id}`] = breakdown;
      }
    }
    return result;
  }
  return { count, breakdown, archived, countOpening, countEditorText };
}

async function countEditorChunks(count: TextCounter, text: string, signal: AbortSignal) {
  if (!text.length) return 0;
  // Bound work on long runs of unbroken text and sample across very large fields.
  const chunkSize = 256;
  const sampleCount = 64;
  const stride = Math.max(chunkSize, Math.ceil(text.length / sampleCount));
  let tokens = 0;
  let sampledLength = 0;
  for (let offset = 0; offset < text.length; offset += stride) {
    signal.throwIfAborted();
    const first = text.charCodeAt(offset);
    const from = first >= 0xdc00 && first <= 0xdfff ? offset + 1 : offset;
    let to = Math.min(offset + chunkSize, text.length);
    const last = text.charCodeAt(to - 1);
    if (to < text.length && last >= 0xd800 && last <= 0xdbff) to++;
    const part = await count(text.slice(from, to));
    if (part === undefined) throw new Error('Text tokenizer unavailable');
    tokens += part;
    sampledLength += to - from;
    if (offset + stride < text.length) await Bun.sleep(0);
  }
  return Math.round(tokens * text.length / sampledLength);
}

function assistantText(message: LlmAssistantMessage) {
  return message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
}

async function countText(count: TextCounter, text: string | undefined) {
  if (text === undefined) return;
  if (!text) return 0;
  try { return await count(text); } catch { return; }
}

async function countSections(count: TextCounter, instructions: string | undefined, users: string[],
  { includeHistory = true, opening }: { includeHistory?: boolean; opening?: string } = {},
): Promise<LlmInputBreakdown | undefined> {
  const [instructionTokens, openingTokens, userMessageTokens, history] = await Promise.all([
    countText(count, instructions), countText(count, opening), countText(count, users.at(-1)),
    includeHistory && users.length > 1 ? countText(count, users.join('\n\n')) : undefined,
  ]);
  const userHistoryTokens = includeHistory ? users.length < 2 ? userMessageTokens : history : undefined;
  if (instructionTokens === undefined && openingTokens === undefined && userMessageTokens === undefined && userHistoryTokens === undefined) return;
  return { instructionTokens, openingTokens, userMessageTokens, userHistoryTokens };
}

export function beforeAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) {
    void pending.catch(() => undefined);
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const abort = () => resolve(undefined);
    signal.addEventListener('abort', abort, { once: true });
    void pending.then(resolve, () => resolve(undefined)).finally(() => signal.removeEventListener('abort', abort));
  });
}

function customCountUrl(baseUrl: string, endpoint: string) {
  const base = new URL(baseUrl);
  base.pathname = base.pathname.replace(/\/v1\/$/, '/');
  return new URL(endpoint, base);
}

async function countCustomText(connection: Connection, url: URL, key: string, model: string, text: string, signal: AbortSignal) {
  const response = await sendJson(connection, url, key, { model, prompt: text, add_special_tokens: false }, signal);
  if (response.ok) return tokenCount((await readJson(response, signal))?.count);
  void response.body?.cancel().catch(() => undefined);
  if (response.status !== 400 && response.status !== 422) return;
  const data = await postJson(connection, url, key, { content: text, add_special: false, parse_special: false }, signal);
  if (Array.isArray(data?.tokens)) return data.tokens.length;
}

async function countCustom(connection: Connection, baseUrl: string, key: string, chat: ChatBody, signal: AbortSignal) {
  const url = customCountUrl(baseUrl, 'tokenize');
  const response = await sendJson(connection, url, key, { ...chat, add_generation_prompt: true }, signal);
  if (response.ok) {
    const data = await readJson(response, signal);
    const inputTokens = tokenCount(data?.count);
    if (inputTokens !== undefined) return { kind: 'provider' as const, inputTokens, contextTokens: tokenCount(data?.max_model_len) };
  } else {
    void response.body?.cancel().catch(() => undefined);
    if (response.status !== 400 && response.status !== 422) return;
  }
  const template = await postJson(connection, customCountUrl(baseUrl, 'apply-template'), key, chat, signal);
  if (typeof template?.prompt !== 'string') return;
  const data = await postJson(connection, url, key, { content: template.prompt, add_special: true }, signal);
  if (Array.isArray(data?.tokens)) return { kind: 'estimate' as const, inputTokens: data.tokens.length, contextTokens: undefined };
}

async function sendJson(connection: Connection, url: URL, key: string, body: object, signal: AbortSignal) {
  const jsonBody = JSON.stringify(body);
  if (Buffer.byteLength(jsonBody) > providerBodyByteLimit) throw new Error('Token count request too large');
  return connection.fetch(url, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...connection.headers(key) },
    body: jsonBody, signal,
  });
}

async function readJson(response: Response, signal: AbortSignal) {
  return record(JSON.parse(await readResponseText(response, signal)));
}

async function postJson(connection: Connection, url: URL, key: string, body: object, signal: AbortSignal) {
  const response = await sendJson(connection, url, key, body, signal);
  if (response.ok) return readJson(response, signal);
  void response.body?.cancel().catch(() => undefined);
}
