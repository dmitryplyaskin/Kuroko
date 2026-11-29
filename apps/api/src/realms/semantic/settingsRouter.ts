import { errorBody } from '@kuroko/contracts/errors';
import { isPresetRevision, readPresetName } from '@kuroko/contracts/presets';
import { readWorldSearchSettings, type WorldSearchConnectionCheck, type WorldSearchSettingsState } from '@kuroko/contracts/worldSearchSettings';
import { Router, type RequestHandler, type Response } from 'express';
import type { ProviderKeyStore } from '../../connection/providerKeyStore';
import { createPresetRouter, respondToPresetWrite } from '../../http/presetRouter';
import { probeEmbedding, type createWorldSearchManager } from './manager';
import type { createWorldSearchSettingsStore } from './settingsStore';

export function createWorldSearchSettingsRouter(store: ReturnType<typeof createWorldSearchSettingsStore>,
  manager: ReturnType<typeof createWorldSearchManager>, keys: ProviderKeyStore,
) {
  const router = Router();
  function read(userId: number): WorldSearchSettingsState {
    const { activePresetId, presets } = store.read(userId);
    const preset = presets.find(({ id }) => id === activePresetId) ?? null;
    return { activePresetId, presets, index: manager.progress(userId, preset), keys: keys.list(userId)
      .filter(({ provider }) => provider === 'openrouter').map(({ id, name }) => ({ id, name })) };
  }

  const save: RequestHandler<{ id?: string }> = async (request, response) => {
    const userId: number = response.locals.user.id;
    const { id } = request.params;
    const name = readPresetName(request.body?.name);
    const revision: unknown = request.body?.revision;
    const identity = id ? (isPresetRevision(revision) ? { id, revision } : undefined) : (name ? { name } : undefined);
    if (!identity) {
      response.status(400).json(id ? errorBody('preset_settings_invalid', 'revision') : errorBody('preset_name_invalid', 'name'));
      return;
    }
    const settings = readWorldSearchSettings(request.body);
    if (!settings) {
      response.status(400).json(errorBody('world_search_settings_invalid'));
      return;
    }
    const saved = store.get(userId, id);
    if (identity.id && (!saved || saved.revision !== identity.revision)) {
      respondToPresetWrite(response, saved ? 'conflict' : 'missing-preset', () => read(userId));
      return;
    }
    if (identity.name && store.nameTaken(userId, identity.name)) {
      respondToPresetWrite(response, 'duplicate', () => read(userId));
      return;
    }
    const connection = manager.connection(userId, settings);
    if ((settings.enabled || settings.keyId) && !connection) {
      response.status(400).json(errorBody('provider_key_not_found'));
      return;
    }
    const sameModel = saved?.provider === settings.provider && saved.model === settings.model && saved.keyId === settings.keyId;
    let dimensions = sameModel ? saved.dimensions : null;
    if (settings.enabled && dimensions === null && connection) {
      const detected = await withClient(response, (signal) => probeEmbedding(connection, signal));
      if (detected === undefined) return;
      dimensions = detected;
    }
    const result = store.save(userId, { ...settings, ...identity }, dimensions);
    if (result === 'missing-key') response.status(400).json(errorBody('provider_key_not_found'));
    else respondToPresetWrite(response, result, () => read(userId), id ? 200 : 201);
  };

  router.get('/', (_request, response) => { response.json(read(response.locals.user.id)); });
  router.post('/presets', save);
  router.put('/presets/:id', save);
  router.use('/presets', createPresetRouter({ ...store, read }));

  router.post('/check', async (request, response) => {
    const settings = readWorldSearchSettings(request.body);
    if (!settings) {
      response.status(400).json(errorBody('world_search_settings_invalid'));
      return;
    }
    const connection = manager.connection(response.locals.user.id, settings);
    if (!connection) {
      response.status(400).json(errorBody('provider_key_not_found'));
      return;
    }
    const checked = await withClient(response, async (signal): Promise<WorldSearchConnectionCheck> =>
      ({ dimensions: await probeEmbedding(connection, signal) }));
    if (checked) response.json(checked);
  });
  return router;
}

async function withClient<T>(response: Response, request: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  response.once('close', disconnect);
  try {
    const result = await request(AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]));
    if (!controller.signal.aborted) return result;
  } catch {
    if (!controller.signal.aborted) response.status(424).json(errorBody('world_embeddings_unavailable'));
  } finally {
    response.off('close', disconnect);
  }
}
