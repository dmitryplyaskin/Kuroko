import { isPluginId } from './pluginPolicy';

export type PluginLocalizedText = { ru: string; en: string };
export type FrontendPluginManifest = {
  manifestVersion: 1;
  apiVersion: 1;
  id: string;
  version: string;
  name: PluginLocalizedText;
  description: PluginLocalizedText;
  details?: PluginLocalizedText;
  author: string;
  source?: string;
  documentation?: string;
  capabilities: string[];
  dependencies: string[];
};

export type FrontendPluginPackage = { manifest: FrontendPluginManifest; code: string };
export type InstalledFrontendPlugin = { manifest: FrontendPluginManifest; sha256: string; managedByServer?: true };
export const frontendPluginPackageByteLimit = 2 * 1024 * 1024;

function text(value: unknown, limit: number, multiline = false): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit && value.isWellFormed() &&
    !/\p{Cc}/u.test(multiline ? value.replace(/\r?\n/g, '') : value);
}

function localized(value: unknown, limit: number, multiline = false): value is PluginLocalizedText {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<PluginLocalizedText>;
  return text(item.ru, limit, multiline) && text(item.en, limit, multiline);
}

function webLink(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  const url = URL.parse(value);
  return url !== null && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}

export function readFrontendPluginPackage(value: unknown): FrontendPluginPackage | undefined {
  if (!value || typeof value !== 'object') return;
  const item = value as Record<string, unknown>;
  if (!item.manifest || typeof item.manifest !== 'object' || typeof item.code !== 'string' || !item.code.trim() || !item.code.isWellFormed()) return;
  if (new TextEncoder().encode(item.code).byteLength > frontendPluginPackageByteLimit) return;
  const manifest = item.manifest as Record<string, unknown>;
  const dependencies: unknown = manifest.dependencies ?? [];
  const { details, source, documentation } = manifest;
  if (manifest.manifestVersion !== 1 || manifest.apiVersion !== 1 || !isPluginId(manifest.id) ||
    typeof manifest.version !== 'string' || manifest.version.length > 64 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(manifest.version) ||
    !localized(manifest.name, 100) || !localized(manifest.description, 500) || !text(manifest.author, 100) ||
    (details !== undefined && !localized(details, 4000, true)) || (source !== undefined && !webLink(source)) ||
    (documentation !== undefined && !webLink(documentation)) ||
    !Array.isArray(manifest.capabilities) || manifest.capabilities.length > 30 ||
    !manifest.capabilities.every((entry) => text(entry, 100)) ||
    !Array.isArray(dependencies) || dependencies.length > 30 || !dependencies.every(isPluginId) ||
    new Set(dependencies).size !== dependencies.length || dependencies.includes(manifest.id)) return;
  return { manifest: {
    manifestVersion: 1, apiVersion: 1, id: manifest.id, version: manifest.version,
    name: { ru: manifest.name.ru, en: manifest.name.en },
    description: { ru: manifest.description.ru, en: manifest.description.en }, author: manifest.author,
    ...(details && { details: { ru: details.ru, en: details.en } }), ...(source && { source }), ...(documentation && { documentation }),
    capabilities: [...manifest.capabilities], dependencies: [...dependencies],
  }, code: item.code };
}
