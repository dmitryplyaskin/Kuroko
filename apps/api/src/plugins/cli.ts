import type { Database } from 'bun:sqlite';
import { compatiblePackage, createServerPluginCatalog, parsePluginArtifact } from './catalog';
import { isPluginId, type PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { serverPluginPackageByteLimit } from '@kuroko/contracts/serverPlugin';
import { readGitHubReleaseAsset } from '@kuroko/contracts/githubRelease';
import { comparePluginVersions, findLatestGitHubAsset, readGitHubPluginArtifact, type GitHubRequest } from './githubArtifact';

async function readPackage(path: string | undefined) {
  if (!path) throw new Error('An artifact path is required');
  const limit = serverPluginPackageByteLimit * 2;
  if (/^https?:/i.test(path)) return readGitHubPluginArtifact(path, limit);
  const file = Bun.file(path);
  if (!await file.exists() || file.size > limit) throw new Error('Package is missing or too large');
  const bytes = await file.bytes();
  if (bytes.length > limit) throw new Error('Package is too large');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export async function inspectServerPlugin(path: string | undefined) {
  const { pkg, digest } = parsePluginArtifact(await readPackage(path));
  return { manifest: pkg.manifest, digest, artifact: path };
}

export async function runServerPluginCommand(db: Database, policy: PluginPolicy, args: string[], githubRequest: GitHubRequest = fetch) {
  const [action, target, confirmation, previous] = args;
  const catalog = createServerPluginCatalog(db);
  if (action === 'list') return catalog.list().map(({ id, version, digest, previous_digest, last_good_digest, enabled, activation_json }) =>
    ({ id, version, digest, enabled: Boolean(enabled), previousDigest: previous_digest, lastGoodDigest: last_good_digest,
      lastActivation: activation_json ? JSON.parse(activation_json) as unknown : null }));
  if (action === 'install' || action === 'update') {
    if (policy.mode !== 'enabled') throw new Error('Server policy does not permit installing or updating packages');
    const text = await readPackage(target);
    const { digest } = parsePluginArtifact(text);
    if (confirmation !== digest || (action === 'update' && !previous)) throw new Error('Supply the reviewed artifact digest and the current digest for an update');
    return { ...catalog.install(text, policy, action === 'update' ? previous : undefined), restartRequired: true };
  }
  if (action === 'backup') {
    if (!target) throw new Error('Supply a new destination path');
    db.run('VACUUM INTO ?', [target]);
    return { backup: target };
  }
  if (!isPluginId(target)) throw new Error('Supply a valid plugin ID');
  if (action === 'check-update') {
    const source = readGitHubReleaseAsset(confirmation);
    if (!source) throw new Error('Supply the pinned GitHub Release URL for the installed package');
    const installed = catalog.list().find(({ id }) => id === target);
    if (!installed) throw new Error('Plugin is not installed');
    const currentVersion = catalog.read(target, installed.digest).manifest.version;
    const signal = AbortSignal.timeout(30_000);
    const latest = await findLatestGitHubAsset(source, githubRequest, signal);
    let update = null;
    if (latest) {
      const { pkg, digest } = parsePluginArtifact(await readGitHubPluginArtifact(latest.url, serverPluginPackageByteLimit * 2, githubRequest, signal));
      if (pkg.manifest.id !== target) throw new Error('GitHub Release asset has a different plugin ID');
      const order = comparePluginVersions(pkg.manifest.version, currentVersion);
      if (order === 0 && digest !== installed.digest) throw new Error('GitHub Release changes the package without increasing its version');
      if (order > 0) update = { manifest: pkg.manifest, digest, artifact: latest.url, hostCompatible: compatiblePackage(pkg) };
    }
    return { id: target, currentVersion, currentDigest: installed.digest, update };
  }
  if (action === 'purge') {
    if (confirmation !== '--confirm-offline') throw new Error('Stop the server first and confirm with --confirm-offline');
    catalog.purge(target);
    return { id: target, dataDeleted: true };
  }
  if (!confirmation || !/^[a-f0-9]{64}$/.test(confirmation)) throw new Error('Supply the currently installed digest');
  if (action === 'enable' || action === 'disable') catalog.setEnabled(target, confirmation, action === 'enable');
  else if (action === 'rollback') catalog.rollback(target, confirmation);
  else if (action === 'remove') {
    const dependents = catalog.dependents(target);
    if (dependents.length && previous !== '--allow-disable-dependents') throw new Error(`Dependent packages: ${dependents.join(', ')}`);
    catalog.remove(target, confirmation);
  } else throw new Error('Unknown server plugin command');
  return { id: target, restartRequired: true };
}
