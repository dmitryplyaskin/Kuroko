import { readFrontendPluginPackage, type FrontendPluginManifest } from './frontendPlugin';
import type { ChatToolCall } from './chat';
import type { JsonObject, LlmMessage } from './llm';

export const serverPluginApiVersion = 1;
export const serverPluginHostVersion = '1.0.0';
export const serverPluginPackageByteLimit = 8 * 1024 * 1024;
const encoder = new TextEncoder();

export type ServerPluginManifest = Omit<FrontendPluginManifest, 'manifestVersion' | 'apiVersion' | 'dependencies'> & {
  manifestVersion: 2;
  host: string;
  dependencies: Record<string, string>;
  server: { apiVersion: number; dataVersion: number };
  frontend?: { apiVersion: 1 };
};

export type ServerPluginPackage = { manifest: ServerPluginManifest; server: string; frontend?: string };
export type ServerPluginStatus = {
  id: string;
  source: 'builtin' | 'external';
  version: string;
  activeVersion?: string;
  pendingRestart?: true;
  state: 'active' | 'disabled' | 'blocked' | 'incompatible' | 'dependency_unavailable' | 'failed';
  reason?: 'cycle' | 'dependency' | 'integrity' | 'load' | 'registration' | 'migration';
};
export type ServerPluginCatalog = { plugins: ServerPluginStatus[] };
export type PluginToolCallRequest = { chatId: string; id: string; recordId: string; name: string; arguments: JsonObject };
export type PluginToolCallResponse = { entry: ChatToolCall; message: Extract<LlmMessage, { role: 'tool' }> };

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function range(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 100 && /^(?:\*|[\d.xX^~<>=|* -]*\d[\d.xX^~<>=|* -]*)$/.test(value);
}

export function readServerPluginPackage(value: unknown): ServerPluginPackage | undefined {
  const input = object(value);
  const manifest = object(input?.manifest);
  const server = object(manifest?.server);
  const frontend = object(manifest?.frontend);
  const dependencies = object(manifest?.dependencies ?? {});
  if (!input || manifest?.manifestVersion !== 2 || !server || !dependencies || !range(manifest.host) ||
      !Number.isSafeInteger(server.apiVersion) || Number(server.apiVersion) < 1 ||
      !Number.isSafeInteger(server.dataVersion) || Number(server.dataVersion) < 0 || Number(server.dataVersion) > 1000 ||
      (manifest.frontend !== undefined && frontend?.apiVersion !== 1) ||
      (manifest.frontend === undefined && input.frontend !== undefined) ||
      typeof input.server !== 'string' || !input.server.trim() || !input.server.isWellFormed() ||
      encoder.encode(input.server).byteLength > serverPluginPackageByteLimit ||
      !Object.values(dependencies).every(range)) return;
  const base = readFrontendPluginPackage({
    manifest: { ...manifest, manifestVersion: 1, apiVersion: 1, dependencies: Object.keys(dependencies) },
    code: frontend ? input.frontend : 'export {};',
  });
  if (!base) return;
  const { manifestVersion: _format, apiVersion: _api, dependencies: _dependencies, ...metadata } = base.manifest;
  return { manifest: { ...metadata, manifestVersion: 2, host: manifest.host, dependencies: dependencies as Record<string, string>,
    server: { apiVersion: Number(server.apiVersion), dataVersion: Number(server.dataVersion) },
    ...(frontend && { frontend: { apiVersion: 1 as const } }) }, server: input.server,
    ...(frontend && { frontend: base.code }) };
}
