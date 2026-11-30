import { isApiKey } from '@kuroko/contracts/connectionSettings';
import type { SavedRealm } from '@kuroko/contracts/realms';
import type { StoredWorldIndex, WorldIndexAction, WorldIndexModel, WorldIndexState, WorldIndexStatus,
  WorldSearchPreset, WorldSearchSettings } from '@kuroko/contracts/worldSearchSettings';
import type { Database } from 'bun:sqlite';
import type { ProviderKeyStore } from '../../connection/providerKeyStore';
import type { createRealmStore } from '../realmStore';
import { worldRecords } from '../worldRecords';
import { embeddingConnection, worldSearchConfig, type WorldEmbeddingConnection, type WorldSearchConfig, type WorldSearchServices } from './config';
import { createWorldEmbeddings } from './embeddings';
import { createWorldIndexProfiles, type IndexedModel } from './indexProfiles';
import { WorldSearchHttpError } from './serviceHttp';
import type { createWorldSearchSettingsStore } from './settingsStore';
import { createWorldVectorIndex } from './vectorIndex';
import { createSemanticWorldSearch, worldPassageCount, worldScope } from './worldSearch';

type Candidate = { settings: IndexedModel; config: WorldSearchConfig };
type Job = NonNullable<WorldIndexStatus['job']> & { controller: AbortController };
type Removal = NonNullable<WorldIndexState['removal']>;

function modelOf({ config: { profile, provider, model } }: Candidate): WorldIndexModel {
  return { profile, provider, model };
}

function collectionName(profile: string) {
  return /^zvec:(world_[a-f0-9]{20})$/.exec(profile)?.[1];
}

function hasRecords(saved: SavedRealm) {
  for (const { entry } of worldRecords(saved.realm)) if (entry.content.length) return true;
  return false;
}

export function createWorldSearchManager(db: Database, findRealm: ReturnType<typeof createRealmStore>['find'],
  settingsStore: ReturnType<typeof createWorldSearchSettingsStore>, keys: ProviderKeyStore, services: WorldSearchServices,
) {
  const vectors = createWorldVectorIndex(services.indexDirectory);
  const profiles = createWorldIndexProfiles(db);
  const jobs = new Map<string, Job>();
  const removals = new Map<string, Removal>();
  const shutdown = new AbortController();
  let queue = Promise.resolve();
  let closing: Promise<void> | undefined;
  let cleanupTimer: ReturnType<typeof setInterval> | undefined;
  let cleanupPending = false;
  const pendingCleanup = db.query<{ profile: string; realmId: string; userId: number }, []>(
    'SELECT profile, realm_id AS realmId, user_id AS userId FROM world_index_cleanup');
  const finishCleanup = db.transaction((userId: number, id: string, profile: string) => {
    profiles.remove(userId, id, profile);
    db.run('DELETE FROM world_index_cleanup WHERE user_id = ? AND realm_id = ? AND profile = ?', [userId, id, profile]);
  });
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

  function candidate(userId: number, settings: WorldSearchPreset | IndexedModel | null): Candidate | undefined {
    if (!settings || settings.dimensions === null) return;
    const client = connection(userId, settings);
    if (!client) return;
    const config = worldSearchConfig(client, settings.dimensions, settings.minScore);
    if ('profile' in settings && settings.profile !== config.profile) return;
    return { config, settings: { enabled: true, provider: settings.provider, model: settings.model, keyId: settings.keyId,
      minScore: settings.minScore, profile: config.profile, dimensions: settings.dimensions } };
  }

  function candidates(userId: number, active: WorldSearchPreset) {
    const known = new Map<string, Candidate>();
    for (const settings of [active, ...profiles.list(userId), ...settingsStore.read(userId).presets]) {
      const value = candidate(userId, settings);
      if (value && !known.has(value.config.profile)) known.set(value.config.profile, value);
    }
    return known;
  }

  function configuration(userId: number, id: string) {
    const active = settingsStore.get(userId);
    if (!active?.enabled) return;
    const target = candidate(userId, active);
    const selection = profiles.selected(userId, id);
    return selection && target?.config.profile !== selection ? candidates(userId, active).get(selection) : target;
  }

  function describe(userId: number, saved: SavedRealm, indexed = profiles.revisions(userId, saved.id)) {
    const active = settingsStore.get(userId);
    if (!active?.enabled || !hasRecords(saved)) return;
    const known = candidates(userId, active);
    const target = candidate(userId, active);
    const selectedId = profiles.selected(userId, saved.id);
    const selected = selectedId ? known.get(selectedId) : undefined;
    const chosen = selectedId ? selected : target;
    const revisions = new Map(indexed.map(({ profile, revision }) => [profile, revision]));
    const available = [...known.values()].filter(({ config }) =>
      revisions.get(config.profile) === saved.revision && vectors.exists(config.collection));
    const stored = selectedId ? profiles.list(userId).find(({ profile }) => profile === selectedId) : undefined;
    const model = chosen ? modelOf(chosen) : { profile: stored?.profile ?? '', provider: stored?.provider ?? active.provider, model: stored?.model ?? active.model };
    const ready = available.some(({ config }) => config.profile === model.profile);
    const previous = chosen && revisions.get(model.profile) != null && vectors.exists(chosen.config.collection);
    const state = ready ? 'ready' : previous ? 'stale' : available.length ? 'different' : 'missing';
    const running = jobs.get(saved.id);
    const status: WorldIndexStatus = {
      state, model, canBuild: Boolean(chosen), selection: selectedId ? 'world' : 'default',
      defaultModel: { provider: active.provider, model: active.model },
      target: target ? modelOf(target) : null, available: available.map(modelOf),
    };
    if (running) {
      const { status: jobStatus, model, done, total } = running;
      status.job = { status: jobStatus, model, done, total };
    }
    return { status, chosen, target, available };
  }

  function enqueue(run: () => Promise<void>) {
    queue = queue.then(run).catch((error) => console.warn('world_search_index_job_failed', error));
  }

  async function removeProjection(userId: number, id: string, profile: string) {
    const name = collectionName(profile);
    if (name) await vectors.removeWorld(name, worldScope(userId, id), shutdown.signal);
    profiles.remove(userId, id, profile);
  }

  function requestCleanup() {
    if (cleanupPending || shutdown.signal.aborted) return;
    cleanupPending = true;
    for (const { userId, realmId } of pendingCleanup.all()) if (!findRealm(userId, realmId)) cancel(realmId);
    enqueue(async () => {
      try {
        for (const { profile, realmId, userId } of pendingCleanup.all()) {
          try {
            const name = collectionName(profile);
            if (!name) throw new Error('Invalid world index profile.');
            await vectors.removeWorld(name, worldScope(userId, realmId), shutdown.signal);
            finishCleanup.immediate(userId, realmId, profile);
          } catch (error) {
            if (!shutdown.signal.aborted) console.warn('world_search_index_cleanup_failed', error);
          }
        }
      } finally { cleanupPending = false; }
    });
  }

  function deleteIndex(userId: number, id: string, profile: string) {
    const job = jobs.get(id);
    if (!collectionName(profile) || (job && job.status !== 'failed')) return false;
    // Stop using this projection before native deletion. An interrupted removal stays visible for retry.
    if (!profiles.unpublish(userId, id, profile)) return false;
    if (job?.model.profile === profile) cancel(id);
    const removal: Removal = { profile, status: 'pending' };
    removals.set(id, removal);
    enqueue(async () => {
      try {
        await removeProjection(userId, id, profile);
        if (removals.get(id) === removal) removals.delete(id);
      } catch (error) {
        removal.status = 'failed';
        if (!shutdown.signal.aborted) console.warn('world_search_index_delete_failed', error);
      }
    });
    return true;
  }

  function status(userId: number, saved: SavedRealm): WorldIndexState {
    const indexed = profiles.revisions(userId, saved.id);
    const visible = indexed.filter(({ profile }) => {
      const name = collectionName(profile);
      return name && vectors.exists(name);
    });
    const models = new Map<string, NonNullable<StoredWorldIndex['model']>>();
    if (visible.length) {
      for (const { profile, provider, model } of profiles.list(userId)) models.set(profile, { provider, model });
      for (const preset of settingsStore.read(userId).presets) {
        if (preset.dimensions === null) continue;
        const { profile, provider, model } = worldSearchConfig(embeddingConnection(preset, services), preset.dimensions, preset.minScore);
        if (!models.has(profile)) models.set(profile, { provider, model });
      }
    }
    const stored = visible.map(({ profile, revision }): StoredWorldIndex => ({
      profile, model: models.get(profile) ?? null,
      status: revision === null ? 'incomplete' : revision === saved.revision ? 'ready' : 'stale',
    }));
    const search = describe(userId, saved, indexed)?.status;
    return {
      ...(search ?? { state: hasRecords(saved) ? 'disabled' : 'empty' }),
      revision: saved.revision, stored, removal: removals.get(saved.id),
    };
  }

  function cancel(id: string) {
    jobs.get(id)?.controller.abort();
    jobs.delete(id);
  }

  function close() {
    if (!closing) {
      shutdown.abort();
      if (cleanupTimer) clearInterval(cleanupTimer);
      for (const id of jobs.keys()) cancel(id);
      closing = queue.then(() => vectors.close());
    }
    return closing;
  }

  function apply(userId: number, saved: SavedRealm, action: WorldIndexAction) {
    if (action.action === 'cancel') {
      cancel(saved.id);
      return true;
    }
    if (shutdown.signal.aborted || saved.revision !== action.revision) return false;
    if (removals.get(saved.id)?.status === 'pending') return false;
    if (action.action === 'delete') return deleteIndex(userId, saved.id, action.profile);
    const info = describe(userId, saved);
    if (!info || (info.status.job && info.status.job.status !== 'failed')) return false;
    if (action.action === 'use-default') {
      profiles.clear(userId, saved.id);
      cancel(saved.id);
      return true;
    }
    const existing = info.available.find(({ config }) => config.profile === action.profile);
    if (existing) {
      profiles.apply(userId, saved.id, existing.settings);
      cancel(saved.id);
      return true;
    }
    if (action.action === 'use') return false;
    const match = [info.target, info.chosen].find((item) => item?.config.profile === action.profile);
    if (!match) return false;
    const job: Job = { status: 'queued', model: modelOf(match), done: 0, total: worldPassageCount(saved.realm), controller: new AbortController() };
    jobs.set(saved.id, job);
    enqueue(async () => {
      const signal = AbortSignal.any([shutdown.signal, job.controller.signal]);
      if (signal.aborted) return;
      job.status = 'indexing';
      const isActive = () => Boolean(settingsStore.get(userId)?.enabled &&
        (match.settings.provider === 'ollama' || (match.settings.keyId && keys.has(userId, 'openrouter', match.settings.keyId))));
      const search = createSemanticWorldSearch(db, findRealm, match.config, vectors, userId, isActive);
      try {
        if (!isActive() || !await search.indexWorld(saved.id, saved.revision, signal, (done) => { job.done = done; })) {
          job.status = 'failed';
          return;
        }
        if (signal.aborted || jobs.get(saved.id) !== job) return;
        if (findRealm(userId, saved.id)?.revision !== saved.revision || !isActive()) {
          job.status = 'failed';
          return;
        }
        if (profiles.selected(userId, saved.id)) profiles.apply(userId, saved.id, match.settings);
        else profiles.remember(userId, match.settings);
        jobs.delete(saved.id);
        if (removals.get(saved.id)?.profile === match.config.profile) removals.delete(saved.id);
      } catch (error) {
        if (signal.aborted) return;
        job.status = 'failed';
        console.warn('world_search_index_failed', error instanceof WorldSearchHttpError ? error.message : error);
      }
    });
    return true;
  }

  return {
    connection, apply, close, status, requestCleanup,
    start(signal: AbortSignal) {
      const stop = () => { void close().catch((error) => console.warn('world_search_index_close_failed', error)); };
      if (signal.aborted) stop();
      else {
        requestCleanup();
        cleanupTimer = setInterval(requestCleanup, 30_000);
        cleanupTimer.unref?.();
        signal.addEventListener('abort', stop, { once: true });
      }
    },
    removeWorld(_userId: number, id: string) {
      cancel(id);
      removals.delete(id);
      requestCleanup();
    },
    progress(userId: number, settings: WorldSearchPreset | null) {
      const current = settings?.enabled ? candidate(userId, settings) : undefined;
      const profile = current && vectors.exists(current.config.collection) ? current.config.profile : '';
      return index.get(profile, userId)!;
    },
    async search(userId: number, saved: SavedRealm, query: readonly string[], signal: AbortSignal) {
      if (!settingsStore.get(userId)?.enabled) return;
      const active = configuration(userId, saved.id);
      if (!active || !query.length) return {};
      const search = createSemanticWorldSearch(db, findRealm, active.config, vectors, userId);
      const hits = await search.search(saved, query, AbortSignal.any([signal, shutdown.signal]));
      const current = configuration(userId, saved.id);
      return current?.config.profile === active.config.profile && current.settings.keyId === active.settings.keyId &&
        current.settings.minScore === active.settings.minScore ? { hits } : {};
    },
  };
}

export async function probeEmbedding(connection: WorldEmbeddingConnection, signal: AbortSignal) {
  const [vector] = await createWorldEmbeddings(connection)(['Kuroko embedding connection test.'], 'document', signal);
  return vector!.length;
}
