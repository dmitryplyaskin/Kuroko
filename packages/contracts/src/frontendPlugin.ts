import { isPluginId } from './pluginPolicy';

export type PluginLocalizedText = { ru: string; en: string };
export type FrontendPluginManifest = {
  manifestVersion: 1;
  apiVersion: 1;
  id: string;
  version: string;
  name: PluginLocalizedText;
  description: PluginLocalizedText;
  author: string;
  source?: string;
  capabilities: string[];
  dependencies: string[];
};

export type FrontendPluginPackage = { manifest: FrontendPluginManifest; code: string };
export type InstalledFrontendPlugin = { manifest: FrontendPluginManifest; sha256: string };
export const frontendPluginPackageByteLimit = 2 * 1024 * 1024;

function text(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit && value.isWellFormed() && !/\p{Cc}/u.test(value);
}

function localized(value: unknown, limit: number): value is PluginLocalizedText {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PluginLocalizedText>;
  return text(item.ru, limit) && text(item.en, limit);
}

export function readFrontendPluginPackage(value: unknown): FrontendPluginPackage | undefined {
  if (!value || typeof value !== 'object') return;
  const item = value as Record<string, unknown>;
  if (!item.manifest || typeof item.manifest !== 'object' || typeof item.code !== 'string' || !item.code.trim() || !item.code.isWellFormed()) return;
  if (new TextEncoder().encode(item.code).byteLength > frontendPluginPackageByteLimit) return;
  const manifest = item.manifest as Record<string, unknown>;
  const dependencies: unknown = manifest.dependencies ?? [];
  if (manifest.manifestVersion !== 1 || manifest.apiVersion !== 1 || !isPluginId(manifest.id) ||
    typeof manifest.version !== 'string' || manifest.version.length > 64 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.version) ||
    !localized(manifest.name, 100) || !localized(manifest.description, 500) || !text(manifest.author, 100) ||
    !Array.isArray(manifest.capabilities) || manifest.capabilities.length > 30 ||
    !manifest.capabilities.every((entry) => text(entry, 100)) ||
    !Array.isArray(dependencies) || dependencies.length > 30 || !dependencies.every(isPluginId) ||
    new Set(dependencies).size !== dependencies.length || dependencies.includes(manifest.id)) return;
  if (manifest.source !== undefined) {
    if (typeof manifest.source !== 'string' || manifest.source.length > 2048) return;
    const source = URL.parse(manifest.source);
    if (!source || !['http:', 'https:'].includes(source.protocol) || source.username || source.password) return;
  }
  return { manifest: {
    manifestVersion: 1, apiVersion: 1, id: manifest.id, version: manifest.version,
    name: { ru: manifest.name.ru, en: manifest.name.en },
    description: { ru: manifest.description.ru, en: manifest.description.en }, author: manifest.author,
    ...(typeof manifest.source === 'string' ? { source: manifest.source } : {}), capabilities: [...manifest.capabilities], dependencies: [...dependencies],
  }, code: item.code };
}
