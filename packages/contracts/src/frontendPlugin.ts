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
export const builtinInterfaceLocales = ['ru', 'en'] as const;
export type BuiltinInterfaceLocale = (typeof builtinInterfaceLocales)[number];
export type InterfaceLocale = { code: string; label: string; fallback: BuiltinInterfaceLocale; direction: 'ltr' | 'rtl' };
export type LocalePackManifest = Omit<FrontendPluginManifest, 'manifestVersion' | 'dependencies'> & {
  manifestVersion: 3;
  locale: InterfaceLocale;
  dependencies: [];
};
export type LocalePack = { manifest: LocalePackManifest; messages: Record<string, string> };
export type BrowserPluginPackage = FrontendPluginPackage | LocalePack;
export type BrowserPluginManifest = BrowserPluginPackage['manifest'];
export type InstalledFrontendPlugin = { manifest: BrowserPluginManifest; sha256: string; managedByServer?: true; githubUrl?: string };
export type PreviewGitHubPluginRequest = { url: string };
export type ConfirmGitHubPluginRequest = { url: string; sha256: string; previousSha256?: string };
export type GitHubPluginPreview = {
  candidate: InstalledFrontendPlugin & { githubUrl: string };
  previous?: InstalledFrontendPlugin;
};
export type GitHubPluginUpdate = { update: GitHubPluginPreview | null };
export const frontendPluginPackageByteLimit = 2 * 1024 * 1024;
const encoder = new TextEncoder();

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
  if (encoder.encode(item.code).byteLength > frontendPluginPackageByteLimit) return;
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

function readLocalePackManifest(manifest: Record<string, unknown>): LocalePackManifest | undefined {
  const locale = manifest.locale as Partial<InterfaceLocale> | undefined;
  if (manifest.manifestVersion !== 3 || !locale || typeof locale !== 'object' || typeof locale.code !== 'string' ||
      locale.code.length > 64 || !text(locale.label, 100) ||
      (locale.fallback !== undefined && locale.fallback !== 'ru' && locale.fallback !== 'en') ||
      (locale.direction !== undefined && locale.direction !== 'ltr' && locale.direction !== 'rtl')) return;
  let code: string | undefined;
  try { [code] = Intl.getCanonicalLocales(locale.code); } catch { return; }
  if (!code || code === 'ru' || code === 'en') return;
  const base = readFrontendPluginPackage({ manifest: { ...manifest, manifestVersion: 1 }, code: 'x' });
  if (!base || base.manifest.dependencies.length) return;
  return { ...base.manifest, manifestVersion: 3, dependencies: [],
    locale: { code, label: locale.label.trim(), fallback: locale.fallback ?? 'ru', direction: locale.direction ?? 'ltr' } };
}

export function readBrowserPluginManifest(value: unknown): BrowserPluginManifest | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const manifest = value as Record<string, unknown>;
  return manifest.manifestVersion === 3 ? readLocalePackManifest(manifest)
    : readFrontendPluginPackage({ manifest, code: 'x' })?.manifest;
}

export function readLocaleMessages(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (!entries.length || entries.length > 4000 || !entries.every(([key, translation]) => key.length <= 160 &&
      /^[a-zA-Z][\w-]*(?:\.[\w-]+)+$/.test(key) && text(translation, 8000, true))) return;
  const messages = Object.fromEntries(entries) as Record<string, string>;
  if (encoder.encode(JSON.stringify(messages)).byteLength <= frontendPluginPackageByteLimit) return messages;
}

export function readBrowserPluginPackage(value: unknown): BrowserPluginPackage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const item = value as Record<string, unknown>;
  const manifest = readBrowserPluginManifest(item.manifest);
  if (manifest?.manifestVersion !== 3) return readFrontendPluginPackage(value);
  if ('code' in item || 'server' in item || 'frontend' in item) return;
  const messages = readLocaleMessages(item.messages);
  if (messages) return { manifest, messages };
}

export function browserPluginPayload(pkg: BrowserPluginPackage): string {
  return 'messages' in pkg ? JSON.stringify(pkg.messages) : pkg.code;
}
