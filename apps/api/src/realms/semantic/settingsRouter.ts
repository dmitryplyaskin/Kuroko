import { errorBody } from '@kuroko/contracts/errors';
import { readWorldSearchSettings, readWorldSearchUpdate, type WorldSearchConnectionCheck, type WorldSearchSettingsState } from '@kuroko/contracts/worldSearchSettings';
import { Router, type Response } from 'express';
import type { ProviderKeyStore } from '../../connection/providerKeyStore';
import { probeEmbedding, type createWorldSearchManager } from './manager';
import type { createWorldSearchSettingsStore } from './settingsStore';

export function createWorldSearchSettingsRouter(store: ReturnType<typeof createWorldSearchSettingsStore>,
  manager: ReturnType<typeof createWorldSearchManager>, keys: ProviderKeyStore,
) {
  const router = Router();
  function read(userId: number): WorldSearchSettingsState {
    const settings = store.get(userId);
    return { settings, index: manager.progress(userId, settings), keys: keys.list(userId)
      .filter(({ provider }) => provider === 'openrouter').map(({ id, name }) => ({ id, name })) };
  }

  router.get('/', (_request, response) => { response.json(read(response.locals.user.id)); });
  router.put('/', async (request, response) => {
    const userId: number = response.locals.user.id;
    const settings = readWorldSearchUpdate(request.body);
    if (!settings) {
      response.status(400).json(errorBody('world_search_settings_invalid'));
      return;
    }
    const saved = store.get(userId);
    if (saved.revision !== settings.revision) {
      response.status(409).json(errorBody('world_search_settings_conflict'));
      return;
    }
    const connection = manager.connection(userId, settings);
    if ((settings.enabled || settings.keyId) && !connection) {
      response.status(400).json(errorBody('provider_key_not_found'));
      return;
    }
    const sameModel = saved.provider === settings.provider && saved.model === settings.model && saved.keyId === settings.keyId;
    let dimensions = sameModel ? saved.dimensions : null;
    if (settings.enabled && dimensions === null && connection) {
      const detected = await withClient(response, (signal) => probeEmbedding(connection, signal));
      if (detected === undefined) return;
      dimensions = detected;
    }
    const result = store.save(userId, settings, dimensions);
    if (result === 'conflict') response.status(409).json(errorBody('world_search_settings_conflict'));
    else if (result === 'key') response.status(400).json(errorBody('provider_key_not_found'));
    else {
      manager.invalidate(userId);
      response.json(read(userId));
    }
  });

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
