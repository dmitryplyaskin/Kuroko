import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { Router } from 'express';
import { errorBody } from '@kuroko/contracts/errors';
import { isApiKey, isConnectionPresetId } from '@kuroko/contracts/connectionSettings';
import { defaultTranslationSettings, isTranslationLanguage, translationInputTransform, translationKeyProviders, translationProviders,
  type SaveTranslationSettings, type TranslateMessageResponse, type TranslationKeyProvider, type TranslationProfile,
  type TranslationSettings, type TranslationSettingsResponse } from '@kuroko/contracts/translation';
import { ChatInputError, type ChatInputTransformer } from '../../chat/chatInputTransforms';
import type { createChatStore } from '../../chat/chatStore';
import type { createConnectionStore } from '../../connection/connectionStore';
import { decryptSecret, encryptSecret } from '../../connection/providerKeyStore';
import { record } from '../../llm/json';
import { translationBlockLimit, translationTextLimit, type createTranslator } from './providers';

function readProfile(value: unknown): TranslationProfile | undefined {
  const profile = record(value);
  if (!profile) return;
  const { target, automatic, presetId } = profile;
  const provider = translationProviders.find((item) => item === profile.provider);
  if (provider && isTranslationLanguage(target) && typeof automatic === 'boolean' &&
    (presetId === null || isConnectionPresetId(presetId))) {
    return { provider, target, automatic, presetId };
  }
}

function readSettings(value: unknown): TranslationSettings | undefined {
  const settings = record(value);
  const incoming = readProfile(settings?.incoming);
  const outgoing = readProfile(settings?.outgoing);
  if (incoming && outgoing) return { incoming, outgoing };
}

export function createTranslationPlugin(db: Database, vaultKey: Buffer, presets: Pick<ReturnType<typeof createConnectionStore>, 'listPresets'>,
  chats: Pick<ReturnType<typeof createChatStore>, 'find'>, translate: ReturnType<typeof createTranslator>, env = process.env) {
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

  function run(userId: number, blocks: string[], profile: TranslationProfile, signal: AbortSignal) {
    if (blocks.reduce((length, block) => length + block.length, 0) > translationTextLimit) throw new ChatInputError('payload_too_large', 413);
    const encrypted = getKey.get(userId, profile.provider)?.encrypted_value;
    const key = encrypted && decryptSecret(vaultKey, userId, `translation:${profile.provider}`, encrypted);
    return translate(userId, blocks, profile, { key, libreUrl }, signal);
  }

  const transform: ChatInputTransformer = async (userId, text, signal) => {
    const [translated] = await run(userId, [text], read(userId).settings.outgoing, signal);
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
    if (!chats.find(userId, chatId)) { response.status(404).json(errorBody('chat_not_found')); return; }
    const key = createHash('sha256').update(JSON.stringify([chatId, revision, incoming, blocks])).digest('hex');
    const saved = cached.get(userId, key);
    if (saved) { response.json({ blocks: JSON.parse(saved.result_json) }); return; }
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    try {
      const translated = await run(userId, blocks, incoming, controller.signal);
      controller.signal.throwIfAborted();
      if (!chats.find(userId, chatId)) { response.status(404).json(errorBody('chat_not_found')); return; }
      cache.run(userId, chatId, key, JSON.stringify(translated), Date.now());
      prune.run(userId, userId);
      response.json({ blocks: translated } satisfies TranslateMessageResponse);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!(error instanceof ChatInputError)) throw error;
      response.status(error.status).json(errorBody(error.code));
    } finally {
      response.off('close', disconnect);
    }
  });
  return { router, transforms: new Map([[translationInputTransform, transform]]) };
}
