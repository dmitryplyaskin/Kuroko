import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { Router } from 'express';
import { errorBody } from '@kuroko/contracts/errors';
import { isApiKey, isConnectionPresetId } from '@kuroko/contracts/connectionSettings';
import { defaultTranslationPrompt, defaultTranslationSettings, isTranslationLanguage, translationInputTransform, translationKeyProviders, translationPromptLimit, translationProviders,
  type SaveTranslationSettings, type TranslateMessageResponse, type TranslationDirection, type TranslationKeyProvider, type TranslationProfile,
  type TranslationSettings, type TranslationSettingsResponse } from '@kuroko/contracts/translation';
import type { SavedChat } from '@kuroko/contracts/chat';
import { ChatInputError, type ChatInputTransformer } from '../../chat/chatInputTransforms';
import type { createChatStore } from '../../chat/chatStore';
import type { createConnectionStore } from '../../connection/connectionStore';
import { decryptSecret, encryptSecret } from '../../connection/providerKeyStore';
import type { createChatTemplate } from '../../instructions/chatPrompt';
import { PromptTemplateError, validatePromptTemplate } from '../../instructions/promptTemplate';
import { record } from '../../llm/json';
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

export function createTranslationPlugin(db: Database, vaultKey: Buffer, presets: Pick<ReturnType<typeof createConnectionStore>, 'listPresets'>,
  chats: Pick<ReturnType<typeof createChatStore>, 'find'>, chatTemplate: ReturnType<typeof createChatTemplate>,
  translate: ReturnType<typeof createTranslator>, env = process.env) {
  const configuredUrl = env.KUROKO_LIBRETRANSLATE_URL && URL.parse(env.KUROKO_LIBRETRANSLATE_URL);
  const libreUrl = configuredUrl && ['http:', 'https:'].includes(configuredUrl.protocol) && !configuredUrl.username && !configuredUrl.password
    ? configuredUrl : undefined;
  const get = db.query<{ settings_json: string; revision: number }, [number]>('SELECT settings_json, revision FROM translation_settings WHERE user_id = ?');
  const upsert = db.query(`INSERT INTO translation_settings (user_id, settings_json, revision) VALUES (?, ?, ?)
    ON CONFLICT (user_id) DO UPDATE SET settings_json = excluded.settings_json, revision = excluded.revision`);
  const keyTypes = db.query<{ provider: TranslationKeyProvider }, [number]>('SELECT provider FROM translation_keys WHERE user_id = ?');
  const getKey = db.query<{ encrypted_value: Uint8Array }, [number, string]>('SELECT encrypted_value FROM translation_keys WHERE user_id = ? AND provider = ?');
  const upsertKey = db.query(`INSERT INTO translation_keys (user_id, provider, encrypted_value) VALUES (?, ?, ?)
    ON CONFLICT (user_id, provider) DO UPDATE SET encrypted_value = excluded.encrypted_value`);
  const deleteKey = db.query('DELETE FROM translation_keys WHERE user_id = ? AND provider = ?');
  const cached = db.query<{ result_json: string }, [number, string]>('SELECT result_json FROM translation_cache WHERE user_id = ? AND source_key = ?');
  const cache = db.query('INSERT OR REPLACE INTO translation_cache (user_id, chat_id, source_key, result_json, updated_at) VALUES (?, ?, ?, ?, ?)');
  const prune = db.query(`DELETE FROM translation_cache WHERE user_id = ? AND source_key IN
    (SELECT source_key FROM translation_cache WHERE user_id = ? ORDER BY updated_at DESC, source_key LIMIT -1 OFFSET 250)`);

  function read(userId: number) {
    const row = get.get(userId);
    return { settings: row ? readSettings(JSON.parse(row.settings_json)) ?? defaultTranslationSettings() : defaultTranslationSettings(), revision: row?.revision ?? 0 };
  }

  function responseFor(userId: number): TranslationSettingsResponse {
    return { ...read(userId), keys: keyTypes.all(userId).map(({ provider }) => provider), libreAvailable: Boolean(libreUrl),
      presets: presets.listPresets(userId).map(({ id, name }) => ({ id, name })) };
  }

  const save = db.transaction((userId: number, input: SaveTranslationSettings) => {
    if (read(userId).revision !== input.revision) return false;
    const key = input.key;
    if (key?.value === null) deleteKey.run(userId, key.provider);
    else if (key) upsertKey.run(userId, key.provider, encryptSecret(vaultKey, userId, `translation:${key.provider}`, key.value));
    upsert.run(userId, JSON.stringify(input.settings), input.revision + 1);
    return true;
  });

  function renderPrompt(userId: number, chat: SavedChat, profile: TranslationProfile, direction: TranslationDirection) {
    if (profile.provider !== 'llm') return;
    const rendered = chatTemplate(userId, chat, { target_language: profile.target, direction }).render(profile.prompt).trim();
    if (!rendered) throw new PromptTemplateError();
    return rendered;
  }

  function run(userId: number, blocks: string[], profile: TranslationProfile, signal: AbortSignal, systemPrompt?: string) {
    if (blocks.reduce((length, block) => length + block.length, 0) > translationTextLimit) throw new ChatInputError('payload_too_large', 413);
    const encrypted = getKey.get(userId, profile.provider)?.encrypted_value;
    const key = encrypted && decryptSecret(vaultKey, userId, `translation:${profile.provider}`, encrypted);
    return translate(userId, blocks, profile, { key, libreUrl, systemPrompt }, signal);
  }

  const transform: ChatInputTransformer = async ({ userId, chat, text, signal }) => {
    const profile = read(userId).settings.outgoing;
    const [translated] = await run(userId, [text], profile, signal, renderPrompt(userId, chat, profile, 'outgoing'));
    if (!translated?.trim()) throw new ChatInputError('translation_failed', 502);
    return translated;
  };

  const router = Router();
  router.get('/settings', (_request, response) => { response.json(responseFor(response.locals.user.id)); });
  router.put('/settings', (request, response) => {
    const userId: number = response.locals.user.id;
    const body = record(request.body);
    const revision = body?.revision;
    const settings = readSettings(body?.settings);
    const rawKey = record(body?.key);
    const keyProvider = translationKeyProviders.find((provider) => provider === rawKey?.provider);
    const keyValue = typeof rawKey?.value === 'string' ? rawKey.value.trim() : rawKey?.value;
    const key = keyProvider && (keyValue === null || isApiKey(keyValue)) ? { provider: keyProvider, value: keyValue } : undefined;
    if (!settings || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || (body?.key !== undefined && !key)) {
      response.status(400).json(errorBody('translation_settings_invalid'));
      return;
    }
    try {
      for (const profile of [settings.incoming, settings.outgoing]) {
        if (profile.provider === 'llm') validatePromptTemplate(profile.prompt);
      }
    } catch (error) {
      if (!(error instanceof PromptTemplateError)) throw error;
      response.status(422).json(error.body);
      return;
    }
    if (!save.immediate(userId, { revision, settings, key })) {
      response.status(409).json(errorBody('translation_settings_conflict'));
      return;
    }
    response.json(responseFor(userId));
  });
  router.post('/message', async (request, response) => {
    const userId: number = response.locals.user.id;
    const { chatId, revision: requestedRevision, blocks } = record(request.body) ?? {};
    if (typeof chatId !== 'string' || !Number.isSafeInteger(requestedRevision) || !Array.isArray(blocks) || !blocks.length || blocks.length > translationBlockLimit ||
        !blocks.every((block): block is string => typeof block === 'string' && block.isWellFormed())) {
      response.status(400).json(errorBody('invalid_request'));
      return;
    }
    const { settings: { incoming }, revision } = read(userId);
    if (revision !== requestedRevision) { response.status(409).json(errorBody('translation_settings_conflict')); return; }
    const chat = chats.find(userId, chatId);
    if (!chat) { response.status(404).json(errorBody('chat_not_found')); return; }
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    try {
      const systemPrompt = renderPrompt(userId, chat, incoming, 'incoming');
      const key = createHash('sha256').update(JSON.stringify([chatId, revision, incoming, systemPrompt, blocks])).digest('hex');
      const saved = cached.get(userId, key);
      if (saved) { response.json({ blocks: JSON.parse(saved.result_json) }); return; }
      const translated = await run(userId, blocks, incoming, controller.signal, systemPrompt);
      controller.signal.throwIfAborted();
      if (!chats.find(userId, chatId)) { response.status(404).json(errorBody('chat_not_found')); return; }
      cache.run(userId, chatId, key, JSON.stringify(translated), Date.now());
      prune.run(userId, userId);
      response.json({ blocks: translated } satisfies TranslateMessageResponse);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof PromptTemplateError) response.status(422).json(error.body);
      else if (error instanceof ChatInputError) response.status(error.status).json(errorBody(error.code));
      else throw error;
    } finally {
      response.off('close', disconnect);
    }
  });
  return { router, transforms: new Map([[translationInputTransform, transform]]) };
}
