import { createHash } from 'node:crypto';
import { errorBody } from '@kuroko/contracts/errors';
import { isApiKey, isConnectionPresetId } from '@kuroko/contracts/connectionSettings';
import { defaultTranslationPrompt, defaultTranslationSettings, isTranslationLanguage, translationInputTransform, translationKeyProviders, translationPromptLimit, translationProviders,
  type SaveTranslationSettings, type TranslateMessageResponse, type TranslationDirection, type TranslationKeyProvider, type TranslationProfile,
  type TranslationSettings, type TranslationSettingsResponse } from '@kuroko/contracts/translation';
import type { SavedChat } from '@kuroko/contracts/chat';
import type { PluginAccountContext, ServerPluginActivation } from '@kuroko/plugin-sdk/server';
import { ChatInputError } from '../../chat/chatInputTransforms';
import type { createConnectionStore } from '../../connection/connectionStore';
import { PromptTemplateError, validatePromptTemplate } from '../../instructions/promptTemplate';
import { record } from '../../llm/json';
import type { createPluginData } from '../data';
import { translationBlockLimit, translationTextLimit, type createTranslator } from './providers';

function readProfile(value: unknown): TranslationProfile | undefined {
  const profile = record(value);
  if (!profile) return;
  const { target, automatic, presetId, prompt = defaultTranslationPrompt } = profile;
  const provider = translationProviders.find((item) => item === profile.provider);
  if (provider && isTranslationLanguage(target) && typeof automatic === 'boolean' &&
    (presetId === null || isConnectionPresetId(presetId)) && typeof prompt === 'string' && prompt.length <= translationPromptLimit &&
    prompt.isWellFormed() && !prompt.includes('\0')) {
    return { provider, target, automatic, presetId, prompt: prompt.trim() ? prompt : defaultTranslationPrompt };
  }
}

function readSettings(value: unknown): TranslationSettings | undefined {
  const settings = record(value);
  const incoming = readProfile(settings?.incoming);
  const outgoing = readProfile(settings?.outgoing);
  const { messageAction = 'toolbar', showDraftButton = true, translateOwnMessages = true } = settings ?? {};
  if (incoming && outgoing && (messageAction === 'toolbar' || messageAction === 'menu') &&
    typeof showDraftButton === 'boolean' && typeof translateOwnMessages === 'boolean') {
    return { incoming, outgoing, messageAction, showDraftButton, translateOwnMessages };
  }
}

export function createTranslationPlugin(data: ReturnType<typeof createPluginData>, presets: Pick<ReturnType<typeof createConnectionStore>, 'listPresets'>,
  translate: ReturnType<typeof createTranslator>, env = process.env): ServerPluginActivation {
  const configuredUrl = env.KUROKO_LIBRETRANSLATE_URL && URL.parse(env.KUROKO_LIBRETRANSLATE_URL);
  const libreUrl = configuredUrl && ['http:', 'https:'].includes(configuredUrl.protocol) && !configuredUrl.username && !configuredUrl.password
    ? configuredUrl : undefined;
  function read(userId: number) {
    const row = record(data.account(userId).get('settings'));
    return { settings: readSettings(row?.settings) ?? defaultTranslationSettings(), revision: typeof row?.revision === 'number' ? row.revision : 0 };
  }

  function responseFor(userId: number): TranslationSettingsResponse {
    return { ...read(userId), keys: data.listSecrets(userId).filter((key): key is TranslationKeyProvider => translationKeyProviders.some((provider) => provider === key)), libreAvailable: Boolean(libreUrl),
      presets: presets.listPresets(userId).map(({ id, name }) => ({ id, name })) };
  }

  const save = data.transaction((userId: number, input: SaveTranslationSettings) => {
    if (read(userId).revision !== input.revision) return false;
    const { key } = input;
    const account = data.account(userId);
    if (key?.value === null) account.secrets.remove(key.provider);
    else if (key) account.secrets.set(key.provider, key.value);
    account.set('settings', { settings: input.settings, revision: input.revision + 1 });
    return true;
  });

  function renderPrompt(context: PluginAccountContext, chat: SavedChat, profile: TranslationProfile, direction: TranslationDirection) {
    if (profile.provider !== 'llm') return;
    const rendered = context.renderChatTemplate(chat.id, profile.prompt, { translation: { target_language: profile.target, direction } }).trim();
    if (!rendered) throw new PromptTemplateError();
    return rendered;
  }

  function run(userId: number, blocks: string[], profile: TranslationProfile, signal: AbortSignal, systemPrompt?: string) {
    if (blocks.reduce((length, block) => length + block.length, 0) > translationTextLimit) throw new ChatInputError('payload_too_large', 413);
    const key = data.account(userId).secrets.get(profile.provider);
    return translate(userId, blocks, profile, { key, libreUrl, systemPrompt }, signal);
  }

  return {
    inputs: [{ id: translationInputTransform, revision: ({ userId }) => read(userId).revision,
      async run(context) {
        const { userId, chat, text, signal } = context;
        const profile = read(userId).settings.outgoing;
        const [translated] = await run(userId, [text], profile, signal, renderPrompt(context, chat, profile, 'outgoing'));
        if (!translated?.trim()) throw new ChatInputError('translation_failed', 502);
        return translated;
      } }],
    routes: [{ method: 'GET', path: '/settings', run: ({ userId }) => ({ body: responseFor(userId) }) },
      { method: 'PUT', path: '/settings', run: ({ userId, body: input }) => saveSettings(userId, input) },
      { method: 'POST', path: '/message', run: translateMessage }],
  };

  function saveSettings(userId: number, input: unknown) {
    const body = record(input);
    const revision = body?.revision;
    const settings = readSettings(body?.settings);
    const rawKey = record(body?.key);
    const keyProvider = translationKeyProviders.find((provider) => provider === rawKey?.provider);
    const keyValue = typeof rawKey?.value === 'string' ? rawKey.value.trim() : rawKey?.value;
    const key = keyProvider && (keyValue === null || isApiKey(keyValue)) ? { provider: keyProvider, value: keyValue } : undefined;
    if (!settings || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || (body?.key !== undefined && !key)) {
      return { status: 400, body: errorBody('translation_settings_invalid') };
    }
    try {
      for (const profile of [settings.incoming, settings.outgoing]) {
        if (profile.provider === 'llm') validatePromptTemplate(profile.prompt);
      }
    } catch (error) {
      if (!(error instanceof PromptTemplateError)) throw error;
      return { status: 422, body: error.body };
    }
    if (!save(userId, { revision, settings, key })) return { status: 409, body: errorBody('translation_settings_conflict') };
    return { body: responseFor(userId) };
  }

  async function translateMessage(context: PluginAccountContext & { body: unknown }) {
    const { userId, signal } = context;
    const { chatId, revision: requestedRevision, blocks } = record(context.body) ?? {};
    if (typeof chatId !== 'string' || !Number.isSafeInteger(requestedRevision) || !Array.isArray(blocks) || !blocks.length || blocks.length > translationBlockLimit ||
        !blocks.every((block): block is string => typeof block === 'string' && block.isWellFormed())) {
      return { status: 400, body: errorBody('invalid_request') };
    }
    const { settings: { incoming }, revision } = read(userId);
    if (revision !== requestedRevision) return { status: 409, body: errorBody('translation_settings_conflict') };
    const chat = context.findChat(chatId);
    if (!chat) return { status: 404, body: errorBody('chat_not_found') };
    try {
      const systemPrompt = renderPrompt(context, chat, incoming, 'incoming');
      const hash = createHash('sha256');
      // Older cached translations may have included Markdown code in the provider request.
      if (blocks.some((block) => /`|~~~| {4}|\t/.test(block))) hash.update('markdown\0');
      const key = hash.update(JSON.stringify([chatId, revision, incoming, systemPrompt, blocks])).digest('hex');
      const saved = data.cache.get(userId, chatId, key);
      if (Array.isArray(saved)) return { body: { blocks: saved } };
      const translated = await run(userId, blocks, incoming, signal, systemPrompt);
      signal.throwIfAborted();
      if (!context.findChat(chatId)) return { status: 404, body: errorBody('chat_not_found') };
      data.cache.set(userId, chatId, key, translated, 250);
      return { body: { blocks: translated } satisfies TranslateMessageResponse };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof PromptTemplateError) return { status: 422, body: error.body };
      if (error instanceof ChatInputError) return { status: error.status, body: errorBody(error.code) };
      throw error;
    }
  }
}
