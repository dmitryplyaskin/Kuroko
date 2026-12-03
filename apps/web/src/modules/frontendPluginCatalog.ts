import { CodedError } from '@kuroko/contracts/errors';
import { readBrowserPluginManifest, type InstalledFrontendPlugin } from '@kuroko/contracts/frontendPlugin';
import { readGitHubReleaseAsset } from '@kuroko/contracts/githubRelease';

export function readFrontendPluginCatalog(catalog: unknown): InstalledFrontendPlugin[] {
  if (!catalog || typeof catalog !== 'object' || !('plugins' in catalog) || !Array.isArray(catalog.plugins)) {
    throw new CodedError('plugin_catalog_invalid');
  }

  const installed: InstalledFrontendPlugin[] = [];
  for (const [index, entry] of catalog.plugins.entries()) {
    const item = entry && typeof entry === 'object' ? entry as Record<string, unknown> : undefined;
    const manifest = readBrowserPluginManifest(item?.manifest);
    if (!manifest || typeof item?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      console.warn('Skipping incompatible frontend plugin catalog entry', index);
      continue;
    }
    const github = readGitHubReleaseAsset(item.githubUrl);
    installed.push({ manifest, sha256: item.sha256,
      ...(item.managedByServer === true ? { managedByServer: true } : github && { githubUrl: github.url }) });
  }
  return installed;
}
