import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { EmbeddingProvider, WorldSearchSettings } from '@kuroko/contracts/worldSearchSettings';

export type WorldEmbeddingConnection = {
  provider: EmbeddingProvider;
  embeddingUrl: URL;
  embeddingKey?: string;
  model: string;
};

export type WorldSearchServices = {
  ollamaUrl: URL;
  openRouterUrl: URL;
  indexDirectory: string;
};

export type WorldSearchConfig = WorldEmbeddingConnection & {
  dimensions: number;
  minScore?: number;
  collection: string;
  profile: string;
};

function serviceUrl(value: string, variable: string) {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`Set ${variable} to an HTTP or HTTPS base URL.`);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

export function readWorldSearchServices(env: NodeJS.ProcessEnv, dataDirectory = 'data'): WorldSearchServices {
  return {
    ollamaUrl: serviceUrl(env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434', 'OLLAMA_BASE_URL'),
    openRouterUrl: serviceUrl(env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1/', 'OPENROUTER_BASE_URL'),
    indexDirectory: resolve(dataDirectory, 'world-index'),
  };
}

export function embeddingConnection({ provider, model }: WorldSearchSettings, services: WorldSearchServices, embeddingKey?: string): WorldEmbeddingConnection {
  return { provider, model, embeddingKey, embeddingUrl: provider === 'ollama' ? services.ollamaUrl : services.openRouterUrl };
}

export function worldSearchConfig(connection: WorldEmbeddingConnection, dimensions: number, minScore: number | null): WorldSearchConfig {
  const { provider, embeddingUrl, model } = connection;
  const version = createHash('sha256').update(JSON.stringify([1, provider, embeddingUrl.href, model, dimensions])).digest('hex').slice(0, 20);
  const collection = `world_${version}`;
  return { ...connection, dimensions, minScore: minScore ?? undefined, collection, profile: `zvec:${collection}` };
}
