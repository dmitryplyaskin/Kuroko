import type { Realm, SavedRealm } from '@kuroko/contracts/realms';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { createRealmStore } from '../realmStore';
import { worldRecordKey, worldRecords } from '../worldRecords';
import type { WorldSearchConfig } from './config';
import { createWorldEmbeddings } from './embeddings';
import { createIndexState } from './indexState';
import type { createWorldVectorIndex, VectorPoint } from './vectorIndex';

const batchSize = 24;
const chunkLength = 2400;
type Passage = { key: string; offset: number; text: string };

function* passages(realm: Realm): Iterable<Passage> {
  for (const { entry, ref, sectionTitle, summary } of worldRecords(realm)) {
    const key = worldRecordKey(ref);
    const heading = [entry.title, sectionTitle, entry.tags?.join(', '), summary].filter(Boolean).join('\n').slice(0, 1000).toWellFormed();
    for (let offset = 0; offset < entry.content.length;) {
      let end = Math.min(offset + chunkLength, entry.content.length);
      if (end < entry.content.length) {
        const line = entry.content.lastIndexOf('\n', end);
        const space = Math.max(line, entry.content.lastIndexOf(' ', end));
        if (line > offset + chunkLength / 2) end = line + 1;
        else if (space > offset + chunkLength / 2) end = space + 1;
        else if (/[\uDC00-\uDFFF]/.test(entry.content[end] ?? '')) end--;
      }
      const text = `${heading}\n${entry.content.slice(offset, end).trim()}`;
      yield { key, offset, text };
      offset = end;
    }
  }
}

function* passageBatches(realm: Realm) {
  let batch: Passage[] = [];
  for (const passage of passages(realm)) {
    batch.push(passage);
    if (batch.length === batchSize) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

function pointId(scope: string, revision: number, { key, offset, text }: Passage) {
  return createHash('sha256').update(JSON.stringify([scope, revision, key, offset, text])).digest('hex');
}

export function worldScope(userId: number, id: string) {
  return createHash('sha256').update(JSON.stringify([userId, id])).digest('hex');
}

export function worldPassageCount(realm: Realm) {
  let count = 0;
  for (const batch of passageBatches(realm)) count += batch.length;
  return count;
}

export function createSemanticWorldSearch(db: Database, findRealm: ReturnType<typeof createRealmStore>['find'], config: WorldSearchConfig,
  index: ReturnType<typeof createWorldVectorIndex>, userId: number, isActive = () => true,
) {
  const state = createIndexState(db, config.profile, userId);
  const collection = index.collection(config);
  const embed = createWorldEmbeddings(config, config.dimensions);

  async function indexWorld(id: string, revision: number, signal: AbortSignal, progress: (done: number) => void = () => {}) {
    signal.throwIfAborted();
    await collection.prepare(signal, state.reset);
    const saved = findRealm(userId, id);
    if (saved?.revision !== revision) return false;
    if (state.ready(id, revision)) return true;
    const scope = worldScope(userId, id);
    const job = state.start(id);
    let done = 0;
    function ensureCurrent() {
      signal.throwIfAborted();
      if (!isActive() || !state.current(id, revision, job.token)) throw new Error('World or embedding settings changed during indexing.');
    }

    try {
      for (const batch of passageBatches(saved.realm)) {
        ensureCurrent();
        const ids = batch.map((passage) => pointId(scope, revision, passage));
        const prior = job.revision === null ? [] : batch.map((passage) => pointId(scope, job.revision!, passage));
        const cached = collection.vectors([...new Set([...ids, ...prior])], signal);
        const vectors = ids.map((point, index) => cached.get(point) ?? (prior[index] ? cached.get(prior[index]) : undefined));
        const missing = batch.filter((_, index) => !vectors[index]);
        const fresh = missing.length ? await embed(missing.map(({ text }) => text), 'document', signal) : [];
        let freshIndex = 0;
        const points = batch.map((passage, index): VectorPoint => ({
          id: ids[index]!, vector: vectors[index] ?? fresh[freshIndex++]!,
          fields: { scope, revision, key: passage.key, offset: passage.offset },
        }));
        ensureCurrent();
        collection.upsert(points, signal);
        progress(done += batch.length);
      }
      ensureCurrent();
      if (!state.finish(id, revision, job.token)) return false;
      await collection.remove(scope, signal, revision).catch((error) => {
        if (!signal.aborted) console.warn('world_search_index_cleanup_failed', error);
      });
      return true;
    } finally {
      state.release(id, job.token);
    }
  }

  return {
    indexWorld,
    async search({ id, revision }: SavedRealm, query: readonly string[], signal: AbortSignal) {
      if (!index.exists(config.collection) || !state.ready(id, revision)) return;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
      try {
        await collection.prepare(deadline, state.reset);
        if (!state.ready(id, revision)) return;
        const vectors = await embed(query, 'query', deadline);
        const hits = await collection.search(worldScope(userId, id), revision, vectors, deadline);
        if (state.ready(id, revision)) return hits;
      } catch {
        signal.throwIfAborted();
      }
    },
  };
}
