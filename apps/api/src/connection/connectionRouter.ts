import { errorBody } from '@kuroko/contracts/errors';
import { isPresetRevision, readPresetName } from '@kuroko/contracts/presets';
import { Router, type RequestHandler, type Response } from 'express';
import {
  isApiKey, isModelId, isProvider, isTokenizerRepo, readConnectionName, readConnectionSettings, readCustomApiOrigin, readCustomBaseUrl,
} from '@kuroko/contracts/connectionSettings';
import type { PasswordConfirmation } from '../auth/authRouter';
import type { createConnectionStore } from './connectionStore';
import type { ProviderConnections } from './providerConnections';
import { listOpenRouterEndpoints, listProviderModels } from './providerModels';
import type { ProviderKeyStore } from './providerKeyStore';
import { createPresetRouter, respondToPresetWrite } from '../http/presetRouter';

const missingKey = errorBody('provider_key_not_found');

export function createConnectionRouter(
  store: ReturnType<typeof createConnectionStore>, keys: ProviderKeyStore, connections: ProviderConnections, passwordConfirmation: PasswordConfirmation,
) {
  const router = Router();
  const save: RequestHandler<{ id?: string }> = (request, response) => {
    const { id } = request.params;
    const name = readPresetName(request.body?.name);
    const revision: unknown = request.body?.revision;
    const identity = id ? (isPresetRevision(revision) ? { id, revision } : undefined) : (name ? { name } : undefined);
    if (!identity) {
      response.status(400).json(id ? errorBody('preset_settings_invalid', 'revision') : errorBody('preset_name_invalid', 'name'));
      return;
    }
    const provider: unknown = request.body?.provider;
    if (provider === 'custom' && !readCustomBaseUrl(request.body?.settings?.baseUrl)) {
      response.status(400).json(errorBody('custom_api_url_invalid', 'baseUrl'));
      return;
    }
    const repo: unknown = request.body?.settings?.tokenizerRepo;
    if (provider === 'custom' && repo !== undefined && !isTokenizerRepo(repo)) {
      response.status(400).json(errorBody('tokenizer_repo_invalid', 'tokenizerRepo'));
      return;
    }
    const settings = isProvider(provider) ? readConnectionSettings(provider, request.body.settings) : undefined;
    const keyId: unknown = request.body?.keyId;
    if (!isProvider(provider) || !settings || (keyId !== null && !isIdentifier(keyId))) {
      response.status(400).json(errorBody('preset_settings_invalid'));
      return;
    }

    const userId: number = response.locals.user.id;
    const result = store.save(userId, { ...identity, provider, settings, keyId });
    if (result === 'provider_key_not_found') response.status(404).json(missingKey);
    else if (result === 'custom_api_key_origin_required' || result === 'custom_api_key_origin_mismatch') {
      response.status(422).json(errorBody(result));
    }
    else respondToPresetWrite(response, result, () => store.read(userId), id ? 200 : 201);
  };

  router.get('/', (_request, response) => { response.json(store.read(response.locals.user.id)); });
  router.post('/presets', save);
  router.put('/presets/:id', save);
  router.use('/presets', createPresetRouter(store));

  router.post('/keys/:provider', (request, response) => {
    const { provider } = request.params;
    const name = readConnectionName(request.body?.name);
    const apiKey: unknown = request.body?.apiKey;
    if (!isProvider(provider) || !name || !isApiKey(apiKey) || name.includes(apiKey)) {
      response.status(400).json(errorBody('provider_key_invalid'));
      return;
    }
    const origin = provider === 'custom' ? readCustomApiOrigin(request.body?.origin) : undefined;
    if (provider === 'custom' && !origin) {
      response.status(400).json(errorBody('custom_api_url_invalid', 'origin'));
      return;
    }

    const key = keys.create(response.locals.user.id, provider, name, apiKey, origin);
    if (!key) {
      response.status(409).json(errorBody('provider_key_name_taken'));
      return;
    }
    response.status(201).json(key);
  });

  router.put('/keys/custom/:id/origin', passwordConfirmation.limitAttempts, async (request, response) => {
    const { id } = request.params;
    if (!isIdentifier(id)) {
      response.status(404).json(missingKey);
      return;
    }
    const origin = readCustomApiOrigin(request.body?.origin);
    if (!origin) {
      response.status(400).json(errorBody('custom_api_url_invalid', 'origin'));
      return;
    }
    const authorized = await passwordConfirmation.verify(request, response);
    if (!authorized) return;
    const userId: number = response.locals.user.id;
    const result = keys.confirmOrigin(userId, id, origin, authorized);
    if (result === 'auth_required') response.status(401).json(errorBody(result));
    else if (result === 'provider_key_not_found') response.status(404).json(missingKey);
    else if (result === 'custom_api_key_origin_mismatch') response.status(409).json(errorBody(result));
    else response.json(store.read(userId));
  });

  router.delete('/keys/:provider/:id', (request, response) => {
    const { provider, id } = request.params;
    const userId: number = response.locals.user.id;
    if (!isProvider(provider) || !keys.remove(userId, provider, id)) {
      response.status(404).json(missingKey);
      return;
    }
    response.json(store.read(userId));
  });

  router.post('/models', async (request, response) => {
    const provider: unknown = request.body?.provider;
    const keyId: unknown = request.body?.keyId;
    const id = isIdentifier(keyId) ? keyId : undefined;
    const anonymous = provider === 'custom' && (keyId === null || keyId === '');
    if (!isProvider(provider) || (!anonymous && !id)) {
      response.status(400).json(errorBody('model_catalog_selection_invalid'));
      return;
    }
    const baseUrl = provider === 'custom' ? readCustomBaseUrl(request.body?.baseUrl) : undefined;
    if (provider === 'custom' && !baseUrl) {
      response.status(400).json(errorBody('custom_api_url_invalid', 'baseUrl'));
      return;
    }

    const auth = id ? keys.resolve(response.locals.user.id, provider, id, baseUrl) : { apiKey: '' };
    if (auth.code) {
      response.status(auth.code === 'provider_key_not_found' ? 404 : 422).json(errorBody(auth.code));
      return;
    }
    const { apiKey } = auth;
    if (!anonymous && !isApiKey(apiKey)) {
      response.status(400).json(errorBody('model_catalog_key_invalid'));
      return;
    }

    await withCatalogClient(response, async (signal) => {
      const result = await listProviderModels(provider, apiKey, connections, signal, baseUrl);
      if (signal.aborted) return;
      if ('code' in result) response.status(result.status).json(errorBody(result.code));
      else response.json({ models: result.models.filter(({ id }) => !apiKey || !id.includes(apiKey)) });
    });
  });

  router.post('/openrouter/endpoints', async (request, response) => {
    const { model, keyId } = request.body ?? {};
    if (!isModelId(model) || !isIdentifier(keyId)) {
      response.status(400).json(errorBody('model_catalog_selection_invalid'));
      return;
    }
    const apiKey = keys.getForProvider(response.locals.user.id, 'openrouter', keyId)?.trim();
    if (!isApiKey(apiKey)) {
      response.status(404).json(missingKey);
      return;
    }
    await withCatalogClient(response, async (signal) => {
      const endpoints = await listOpenRouterEndpoints(model, apiKey, connections.openrouter, signal);
      if (signal.aborted) return;
      if (!endpoints) response.status(424).json(errorBody('openrouter_endpoints_unavailable'));
      else response.json({ endpoints });
    });
  });

  return router;
}

async function withCatalogClient(response: Response, load: (signal: AbortSignal) => Promise<void>) {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  response.once('close', disconnect);
  try {
    await load(controller.signal);
  } finally {
    response.off('close', disconnect);
  }
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f\d-]{32,36}$/i.test(value);
}
