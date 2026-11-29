import type { Realm, SavedRealm } from '@kuroko/contracts/realms';
import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import type { createRealmStore } from '../realmStore';
import { worldRecordKey, worldRecords } from '../worldRecords';
import type { WorldSearchConfig } from './config';
import { createWorldEmbeddings } from './embeddings';
import { createIndexState, type IndexJob } from './indexState';
import type { createWorldVectorIndex, VectorPoint } from './vectorIndex';

const batchSize = 24;
const chunkLength = 2400;
const retryDelay = 30_000;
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

function worldScope(userId: number, id: string) {
  return createHash('sha256').update(JSON.stringify([userId, id])).digest('hex');
}

export function createSemanticWorldSearch(db: Database, findRealm: ReturnType<typeof createRealmStore>['find'], config: WorldSearchConfig,
  index: ReturnType<typeof createWorldVectorIndex>, userId: number, isActive = () => true,
) {
  const state = createIndexState(db, config.profile, userId);
  const collection = index.collection(config);
  const embed = createWorldEmbeddings(config, config.dimensions);
  let prepared = false;

  function renew(job: IndexJob, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!isActive()) throw new DOMException('Embedding settings changed.', 'AbortError');
    state.renew(job);
  }

  async function indexWorld(job: IndexJob, saved: SavedRealm, scope: string, signal: AbortSignal) {
    const { revision } = saved;
    const previousRevision = job.revision;
    for (const batch of passageBatches(saved.realm)) {
      renew(job, signal);
      const prior = previousRevision === null ? [] : batch.map((passage) => pointId(scope, previousRevision, passage));
      const cached = prior.length ? collection.vectors(prior, signal) : undefined;
      const vectors = batch.map((_, index) => cached?.get(prior[index]!));
      const missing = batch.filter((_, index) => !vectors[index]);
      renew(job, signal);
      const fresh = missing.length ? await embed(missing.map(({ text }) => text), 'document', signal) : [];
      let freshIndex = 0;
      const points = batch.map((passage, index): VectorPoint => ({
        id: pointId(scope, revision, passage), vector: vectors[index] ?? fresh[freshIndex++]!,
        fields: { scope, revision, key: passage.key, offset: passage.offset },
      }));
      renew(job, signal);
      collection.upsert(points, signal);
    }
    renew(job, signal);
    await collection.remove(scope, signal, revision);
    state.finish(job, revision);
  }

  async function reconcileNext(signal: AbortSignal) {
    signal.throwIfAborted();
    if (!prepared) {
      await collection.prepare(signal, state.reset);
      prepared = true;
    }
    const job = isActive() ? state.next() : undefined;
    if (!job) return false;
    try {
      const scope = worldScope(job.userId, job.realmId);
      const saved = findRealm(job.userId, job.realmId);
      if (saved) await indexWorld(job, saved, scope, signal);
      else {
        await collection.remove(scope, signal);
        state.remove(job);
      }
    } catch (error) {
      state.retry(job, signal.aborted || !isActive() ? 0 : retryDelay);
      throw error;
    }
    return true;
  }

  return {
    reconcileNext,
    async search({ id, revision }: SavedRealm, query: readonly string[], signal: AbortSignal) {
      if (!prepared || !state.ready(id, userId, revision)) return;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
      try {
        const vectors = await embed(query, 'query', deadline);
        const hits = await collection.search(worldScope(userId, id), revision, vectors, deadline);
        if (state.ready(id, userId, revision)) return hits;
      } catch {
        signal.throwIfAborted();
      }
    },
  };
}
