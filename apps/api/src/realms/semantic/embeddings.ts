import type { WorldEmbeddingConnection } from './config';
import { isVector, object, serviceJson } from './serviceHttp';

export function createWorldEmbeddings({ provider, embeddingUrl, embeddingKey, model }: WorldEmbeddingConnection, dimensions?: number) {
  const local = provider === 'ollama';
  const url = new URL(local ? 'api/embed' : 'embeddings', embeddingUrl);
  const headers: Record<string, string> = embeddingKey ? { Authorization: `Bearer ${embeddingKey}` } : {};
  const queryInstruction = /qwen3-embedding/i.test(model)
    ? 'Instruct: Retrieve fictional world records that answer the query.\nQuery: ' : '';

  return async (texts: readonly string[], kind: 'query' | 'document', signal: AbortSignal): Promise<number[][]> => {
    const input = kind === 'query' && queryInstruction ? texts.map((text) => queryInstruction + text) : texts;
    const body = local ? { model, input, truncate: false } : { model, input, encoding_format: 'float' };
    const reply = object(await serviceJson(provider, url, 'POST', headers, signal, body));
    const vectors = local ? reply?.embeddings : readOpenRouterVectors(reply?.data, input.length);
    const size = dimensions ?? (Array.isArray(vectors) && Array.isArray(vectors[0]) ? vectors[0].length : 0);
    if (size < 1 || size > 8192 || !Array.isArray(vectors) || vectors.length !== input.length || !vectors.every((vector) => isVector(vector, size))) {
      throw new Error('Embedding provider returned incompatible vectors.');
    }
    return vectors;
  };
}

function readOpenRouterVectors(value: unknown, count: number) {
  if (!Array.isArray(value) || value.length !== count) return;
  const byIndex = new Map<number, unknown>();
  for (const raw of value) {
    const item = object(raw);
    if (!item) return;
    const { index, embedding } = item;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count || byIndex.has(index)) return;
    byIndex.set(index, embedding);
  }
  return Array.from({ length: count }, (_, index) => byIndex.get(index));
}
