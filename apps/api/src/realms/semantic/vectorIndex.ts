import type { ZVecCollection, ZVecStatus } from '@zvec/zvec';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { WorldSearchConfig } from './config';
import { isVector } from './serviceHttp';

export type SemanticHit = { key: string; offset: number };
export type VectorPoint = { id: string; vector: number[]; fields: SemanticHit & { scope: string; revision: number } };

function requireSuccess(status: ZVecStatus) {
  if (!status.ok) throw new Error(`Zvec ${status.code}: ${status.message}`);
}

export function createWorldVectorIndex(directory: string) {
  const collections = new Map<string, ZVecCollection>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;

  function getCollection(name: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const collection = collections.get(name);
    if (closed || !collection) throw new Error('World vector index is closed.');
    return collection;
  }

  async function track<T>(operation: Promise<T>) {
    pending.add(operation);
    try {
      return await operation;
    } finally {
      pending.delete(operation);
    }
  }

  return {
    exists: (name: string) => existsSync(join(directory, name)),
    async removeWorld(name: string, scope: string, signal: AbortSignal) {
      const path = join(directory, name);
      if (!existsSync(path)) return;
      const { ZVecOpen } = await import('@zvec/zvec');
      signal.throwIfAborted();
      if (closed) return;
      if (!collections.has(name)) collections.set(name, ZVecOpen(path));
      requireSuccess(await track(getCollection(name, signal).deleteByFilter(`scope = '${scope}'`)));
    },
    collection({ collection: name, dimensions, minScore }: WorldSearchConfig) {
      return {
        async prepare(signal: AbortSignal, onMissing: () => void) {
          if (collections.has(name)) return;
          const { ZVecCreateAndOpen, ZVecOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType, ZVecMetricType }
            = await import('@zvec/zvec');
          signal.throwIfAborted();
          if (closed) throw new Error('World vector index is closed.');
          if (collections.has(name)) return;
          const path = join(directory, name);
          if (existsSync(path)) {
            collections.set(name, ZVecOpen(path));
            return;
          }
          onMissing();
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          collections.set(name, ZVecCreateAndOpen(path, new ZVecCollectionSchema({
            name,
            fields: [
              { name: 'scope', dataType: ZVecDataType.STRING, indexParams: { indexType: ZVecIndexType.INVERT } },
              { name: 'revision', dataType: ZVecDataType.INT64 },
              { name: 'key', dataType: ZVecDataType.STRING },
              { name: 'offset', dataType: ZVecDataType.INT32 },
            ],
            vectors: { name: 'embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: dimensions,
              indexParams: { indexType: ZVecIndexType.FLAT, metricType: ZVecMetricType.COSINE } },
          })));
        },
        vectors(ids: string[], signal: AbortSignal) {
          const documents = getCollection(name, signal).fetchSync({ ids, outputFields: [], includeVector: true });
          const vectors = new Map<string, number[]>();
          for (const [id, { vectors: { embedding } }] of Object.entries(documents)) {
            const vector = embedding instanceof Float32Array ? Array.from(embedding) : embedding;
            if (isVector(vector, dimensions)) vectors.set(id, vector);
          }
          return vectors;
        },
        upsert(points: VectorPoint[], signal: AbortSignal) {
          getCollection(name, signal).upsertSync(points.map(({ id, vector, fields }) =>
            ({ id, fields, vectors: { embedding: vector } }))).forEach(requireSuccess);
        },
        async remove(scope: string, signal: AbortSignal, beforeRevision?: number) {
          const filter = `scope = '${scope}'` + (beforeRevision === undefined ? '' : ` AND revision < ${beforeRevision}`);
          requireSuccess(await track(getCollection(name, signal).deleteByFilter(filter)));
        },
        async search(scope: string, revision: number, vectors: number[][], signal: AbortSignal): Promise<SemanticHit[][]> {
          const collection = getCollection(name, signal);
          const filter = `scope = '${scope}' AND revision = ${revision}`;
          const results = await Promise.all(vectors.map((vector) => track(collection.query({
            fieldName: 'embedding', vector, filter, topk: 15, outputFields: ['key', 'offset'], includeVector: false,
          }))));
          signal.throwIfAborted();
          return results.map((documents) => documents.flatMap(({ score, fields: { key, offset } }): SemanticHit[] => {
            // For cosine distance, the SDK returns 1 - cosine similarity.
            const similarity = Math.max(-1, Math.min(1, 1 - score));
            return Number.isFinite(score) && (minScore === undefined || similarity >= minScore)
              && typeof key === 'string' && Number.isSafeInteger(offset) && offset >= 0 ? [{ key, offset }] : [];
          }));
        },
      };
    },
    async close() {
      closed = true;
      await Promise.allSettled(pending);
      for (const collection of collections.values()) collection.closeSync();
      collections.clear();
    },
  };
}
