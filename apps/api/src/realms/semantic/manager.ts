import { isApiKey } from '@kuroko/contracts/connectionSettings';
import type { SavedRealm } from '@kuroko/contracts/realms';
import type { WorldSearchSettings, SavedWorldSearchSettings } from '@kuroko/contracts/worldSearchSettings';
import type { Database } from 'bun:sqlite';
import type { ProviderKeyStore } from '../../connection/providerKeyStore';
import type { createRealmStore } from '../realmStore';
import { embeddingConnection, worldSearchConfig, type WorldEmbeddingConnection, type WorldSearchServices } from './config';
import { createWorldEmbeddings } from './embeddings';
import { WorldSearchHttpError } from './serviceHttp';
import type { createWorldSearchSettingsStore } from './settingsStore';
import { createWorldVectorIndex } from './vectorIndex';
import { createSemanticWorldSearch } from './worldSearch';

const pollDelay = 2000;

export function createWorldSearchManager(db: Database, findRealm: ReturnType<typeof createRealmStore>['find'],
  settingsStore: ReturnType<typeof createWorldSearchSettingsStore>, keys: ProviderKeyStore, services: WorldSearchServices,
) {
  type Worker = { revision: number; profile: string; retryAt: number; controller: AbortController; search: ReturnType<typeof createSemanticWorldSearch> };
  const workers = new Map<number, Worker>();
  const vectors = createWorldVectorIndex(services.indexDirectory);
  const index = db.query<{ ready: number; total: number }, [string, number]>(`
    SELECT count(i.revision) AS ready, count(r.id) AS total
    FROM realms r LEFT JOIN world_search_index i ON i.profile = ? AND i.realm_id = r.id AND i.revision = r.revision AND i.user_id = r.user_id
    WHERE r.user_id = ?
  `);

  function connection(userId: number, settings: WorldSearchSettings) {
    if (settings.provider === 'ollama') return embeddingConnection(settings, services);
    const key = settings.keyId && keys.getForProvider(userId, 'openrouter', settings.keyId)?.trim();
    if (isApiKey(key)) return embeddingConnection(settings, services, key);
  }

  function invalidate(userId: number) {
    workers.get(userId)?.controller.abort();
    workers.delete(userId);
  }

  function activeConfiguration(userId: number, settings: SavedWorldSearchSettings) {
    const current = settingsStore.get(userId);
    return current.enabled && current.revision === settings.revision && current.keyId === settings.keyId;
  }

  function workerFor(userId: number, settings: SavedWorldSearchSettings) {
    const current = workers.get(userId);
    if (!settings.enabled || settings.dimensions === null || (settings.provider === 'openrouter' && !settings.keyId)) {
      invalidate(userId);
      return;
    }
    if (current && current.revision === settings.revision) return current;
    invalidate(userId);
    const client = connection(userId, settings);
    if (!client) return;
    const config = worldSearchConfig(client, settings.dimensions, settings.minScore);
    const worker: Worker = { revision: settings.revision, profile: config.profile, retryAt: 0, controller: new AbortController(),
      search: createSemanticWorldSearch(db, findRealm, config, vectors, userId, () => activeConfiguration(userId, settings)) };
    workers.set(userId, worker);
    return worker;
  }

  function start(signal: AbortSignal) {
    signal.addEventListener('abort', () => {
      for (const userId of workers.keys()) invalidate(userId);
      void vectors.close().catch((error) => console.warn('world_search_index_close_failed', error));
    }, { once: true });
    async function tick() {
      if (signal.aborted) return;
      const enabled = settingsStore.enabled();
      const active = new Set(enabled.map(({ userId }) => userId));
      for (const userId of workers.keys()) if (!active.has(userId)) invalidate(userId);
      let didWork = false;
      for (const { userId } of enabled) {
        const settings = settingsStore.get(userId);
        const worker = workerFor(userId, settings);
        if (signal.aborted) break;
        if (!worker || worker.retryAt > Date.now()) continue;
        const taskSignal = AbortSignal.any([signal, worker.controller.signal]);
        try {
          if (await worker.search.reconcileNext(taskSignal)) didWork = true;
        } catch (error) {
          if (taskSignal.aborted || !activeConfiguration(userId, settings)) continue;
          worker.retryAt = Date.now() + 5000;
          const failure = error instanceof WorldSearchHttpError ? error.message : error;
          console.warn('world_search_index_retry', failure);
        }
      }
      if (!signal.aborted) setTimeout(() => void tick(), didWork ? 0 : pollDelay).unref();
    }
    void tick();
  }

  return {
    connection, invalidate, start,
    progress(userId: number, settings: SavedWorldSearchSettings) {
      return index.get(workerFor(userId, settings)?.profile ?? '', userId)!;
    },
    async search(userId: number, saved: SavedRealm, query: readonly string[], signal: AbortSignal) {
      const settings = settingsStore.get(userId);
      if (!settings.enabled) return;
      const worker = workerFor(userId, settings);
      if (!worker || !query.length) return {};
      try {
        const hits = await worker.search.search(saved, query, AbortSignal.any([signal, worker.controller.signal]));
        return workers.get(userId) === worker && activeConfiguration(userId, settings) ? { hits } : {};
      } catch (error) {
        signal.throwIfAborted();
        if (!worker.controller.signal.aborted) throw error;
        return {};
      }
    },
  };
}

export async function probeEmbedding(connection: WorldEmbeddingConnection, signal: AbortSignal) {
  const [vector] = await createWorldEmbeddings(connection)(['Kuroko embedding connection test.'], 'document', signal);
  return vector!.length;
}
