import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import { CodedError, errorBody, type ApiErrorCode } from '@kuroko/contracts/errors';
import { isPluginId, permitsExternalPlugin, type PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { browserPluginPayload, frontendPluginPackageByteLimit, readBrowserPluginManifest, readBrowserPluginPackage,
  type BrowserPluginManifest, type BrowserPluginPackage, type FrontendPluginManifest, type GitHubPluginPreview, type GitHubPluginUpdate,
  type InstalledFrontendPlugin } from '@kuroko/contracts/frontendPlugin';
import { readGitHubReleaseAsset } from '@kuroko/contracts/githubRelease';
import { reservedPluginId, packageDigest } from './catalog';
import { comparePluginVersions, findLatestGitHubAsset, isSameGitHubReleaseAsset, readGitHubPluginArtifact, type GitHubRequest } from './githubArtifact';
import type { createServerPluginRuntime } from './runtime';

type PackageMetadata = { manifest_json: string; sha256: string; github_url: string | null };
type Row = PackageMetadata & { id: string; code: string; locale: string | null };
type ReleaseAsset = NonNullable<ReturnType<typeof readGitHubReleaseAsset>>;
const isSha256 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function installedMetadata({ manifest_json, sha256, github_url }: PackageMetadata): InstalledFrontendPlugin {
  return { manifest: JSON.parse(manifest_json) as BrowserPluginManifest, sha256, ...(github_url && { githubUrl: github_url }) };
}

function preparePackage(plugin: BrowserPluginPackage) {
  const { manifest } = plugin;
  const payload = browserPluginPayload(plugin);
  const manifestJson = JSON.stringify(manifest);
  const sha256 = createHash('sha256').update(manifestJson).update('\0').update(payload).digest('hex');
  const locale = manifest.manifestVersion === 3 ? manifest.locale.code : null;
  return { manifest, payload, manifestJson, sha256, locale };
}

class GitHubPluginError extends CodedError<ApiErrorCode> {
  constructor(code: ApiErrorCode, readonly status: number) { super(code); }
}

export function createFrontendPluginRouter(db: Database, policy: PluginPolicy, requireUser: RequestHandler,
  server?: Pick<ReturnType<typeof createServerPluginRuntime>, 'activePackages' | 'catalog'>, githubRequest: GitHubRequest = fetch) {
  const router = Router();
  const list = db.query<PackageMetadata, []>('SELECT manifest_json, sha256, github_url FROM frontend_plugins ORDER BY id');
  const find = db.query<Row, [string]>('SELECT id, manifest_json, code, sha256, locale, github_url FROM frontend_plugins WHERE id = ?');
  const findLocale = db.query<{ id: string }, [string]>('SELECT id FROM frontend_plugins WHERE locale = ?');
  const insert = db.query('INSERT INTO frontend_plugins (id, manifest_json, code, sha256, installed_at, locale, github_url) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const update = db.query(`UPDATE frontend_plugins SET manifest_json = ?, code = ?, sha256 = ?, installed_at = ?, github_url = ?
    WHERE id = ? AND sha256 = ? AND locale IS ?`);
  const remove = db.query('DELETE FROM frontend_plugins WHERE id = ? AND sha256 = ?');
  const serverOwns = (id: string) => server?.catalog.has(id) || server?.activePackages.has(id);
  function insertPackage({ manifest, manifestJson, payload, sha256, locale }: ReturnType<typeof preparePackage>, githubUrl: string | null) {
    if (find.get(manifest.id) || serverOwns(manifest.id)) return 'plugin_already_installed';
    if (locale && findLocale.get(locale)) return 'plugin_locale_taken';
    insert.run(manifest.id, manifestJson, payload, sha256, Date.now(), locale, githubUrl);
  }
  const insertFilePackage = db.transaction((pkg: ReturnType<typeof preparePackage>) => insertPackage(pkg, null));
  function replacePackage({ manifest, manifestJson, payload, sha256, locale }: ReturnType<typeof preparePackage>, previous: string, githubUrl: string | null) {
    return Boolean(update.run(manifestJson, payload, sha256, Date.now(), githubUrl, manifest.id, previous, locale).changes);
  }
  function companion(id: string) {
    const pkg = server?.activePackages.get(id);
    if (!pkg?.frontend) return;
    const { manifestVersion: _version, server: _server, frontend: _frontend, host: _host, dependencies, ...metadata } = pkg.manifest;
    const manifest: FrontendPluginManifest = { ...metadata, manifestVersion: 1, apiVersion: 1,
      dependencies: Object.keys(dependencies).filter((dependency) => server?.activePackages.get(dependency)?.frontend) };
    return { manifest, sha256: packageDigest(JSON.stringify([manifest, pkg.frontend])), code: pkg.frontend, locale: null };
  }
  router.get('/', (_request, response) => {
    const plugins = list.all().map(installedMetadata);
    for (const id of server?.activePackages.keys() ?? []) {
      const plugin = companion(id);
      if (plugin && permitsExternalPlugin(policy, id)) plugins.push({ manifest: plugin.manifest, sha256: plugin.sha256, managedByServer: true });
    }
    response.json({ plugins });
  });
  router.get('/:id/code/:sha256', (request, response) => {
    const { id, sha256 } = request.params;
    if (!isPluginId(id) || !permitsExternalPlugin(policy, id)) { response.status(404).end(); return; }
    const plugin = find.get(id) ?? companion(id);
    if (!plugin || plugin.locale !== null || plugin.sha256 !== sha256) { response.status(404).end(); return; }
    response.type('application/javascript').set('Cache-Control', 'no-store').send(plugin.code);
  });
  router.get('/:id/locale/:sha256', (request, response) => {
    const { id, sha256 } = request.params;
    if (!isPluginId(id) || !permitsExternalPlugin(policy, id)) { response.status(404).end(); return; }
    const plugin = find.get(id);
    if (!plugin?.locale || plugin.sha256 !== sha256) { response.status(404).end(); return; }
    response.type('application/json').set('Cache-Control', 'no-store').send(plugin.code);
  });

  function githubRoute(run: (request: Request, response: Response, signal: AbortSignal) => Promise<void>): RequestHandler {
    return async (request, response) => {
      if (policy.mode !== 'enabled') { response.status(403).json(errorBody('plugin_install_disabled')); return; }
      response.set('Cache-Control', 'no-store');
      const controller = new AbortController();
      const disconnect = () => controller.abort();
      response.once('close', disconnect);
      try {
        await run(request, response, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof GitHubPluginError) response.status(error.status).json(errorBody(error.code));
        else throw error;
      } finally { response.off('close', disconnect); }
    };
  }

  function githubSource(url: unknown) {
    const source = readGitHubReleaseAsset(url);
    if (!source) throw new GitHubPluginError('plugin_github_url_invalid', 400);
    return source;
  }

  async function githubPackage(source: ReleaseAsset, signal: AbortSignal) {
    const text = await readGitHubPluginArtifact(source.url, frontendPluginPackageByteLimit * 1.5, githubRequest, signal)
      .catch(() => { throw new GitHubPluginError('plugin_github_unavailable', 502); });
    let input: unknown;
    try { input = JSON.parse(text); } catch { throw new GitHubPluginError('plugin_package_invalid', 400); }
    const plugin = readBrowserPluginPackage(input);
    if (!plugin || reservedPluginId(plugin.manifest.id)) throw new GitHubPluginError('plugin_package_invalid', 400);
    return preparePackage(plugin);
  }

  function previousPackage(pkg: ReturnType<typeof preparePackage>, source: ReleaseAsset, current: Row | null) {
    if (serverOwns(pkg.manifest.id)) throw new GitHubPluginError('plugin_already_installed', 409);
    if (!current) return;
    const previous = installedMetadata(current);
    const manifest = readBrowserPluginManifest(previous.manifest);
    const origin = readGitHubReleaseAsset(previous.githubUrl);
    if (current.github_url && (!origin || !isSameGitHubReleaseAsset(origin, source))) {
      throw new GitHubPluginError('plugin_github_origin_mismatch', 409);
    }
    if (!manifest || current.locale !== pkg.locale) throw new GitHubPluginError('plugin_conflict', 409);
    return { previous, order: comparePluginVersions(pkg.manifest.version, manifest.version) };
  }

  function githubPreview(pkg: ReturnType<typeof preparePackage>, source: ReleaseAsset, previous?: InstalledFrontendPlugin): GitHubPluginPreview {
    return { candidate: { manifest: pkg.manifest, sha256: pkg.sha256, githubUrl: source.url }, ...(previous && { previous }) };
  }

  function verifyNewVersion(pkg: ReturnType<typeof preparePackage>, current: ReturnType<typeof previousPackage>) {
    if (current && current.order <= 0 && (current.previous.githubUrl || current.previous.sha256 !== pkg.sha256)) {
      throw new GitHubPluginError('plugin_github_version_not_newer', 409);
    }
  }

  router.post('/github/preview', requireUser, githubRoute(async (request, response, signal) => {
    const source = githubSource(request.body?.url);
    const pkg = await githubPackage(source, signal);
    const current = previousPackage(pkg, source, find.get(pkg.manifest.id));
    verifyNewVersion(pkg, current);
    response.json(githubPreview(pkg, source, current?.previous));
  }));

  router.post('/github', requireUser, githubRoute(async (request, response, signal) => {
    const source = githubSource(request.body?.url);
    const { sha256, previousSha256 } = request.body;
    if (!isSha256(sha256) || (previousSha256 !== undefined && !isSha256(previousSha256))) {
      throw new GitHubPluginError('plugin_package_invalid', 400);
    }
    const pkg = await githubPackage(source, signal);
    if (pkg.sha256 !== sha256) throw new GitHubPluginError('plugin_github_package_changed', 409);
    const result = db.transaction(() => {
      const row = find.get(pkg.manifest.id);
      if (row?.sha256 !== previousSha256) throw new GitHubPluginError('plugin_conflict', 409);
      const current = previousPackage(pkg, source, row);
      verifyNewVersion(pkg, current);
      if (!row) return insertPackage(pkg, source.url);
      if (!replacePackage(pkg, row.sha256, source.url)) return 'plugin_conflict';
    }).immediate();
    if (result) throw new GitHubPluginError(result, 409);
    response.status(previousSha256 ? 200 : 201).json(githubPreview(pkg, source).candidate);
  }));

  router.get('/:id/github-update', requireUser, githubRoute(async (request, response, signal) => {
    const id = request.params.id;
    const row = isPluginId(id) ? find.get(id) : null;
    const source = readGitHubReleaseAsset(row?.github_url);
    if (!row || !source) throw new GitHubPluginError('plugin_unavailable', 404);
    const latest = await findLatestGitHubAsset(source, githubRequest, signal).catch((error: unknown) => {
      if (error instanceof CodedError && error.code === 'plugin_github_asset_missing') throw new GitHubPluginError(error.code, 404);
      throw new GitHubPluginError('plugin_github_unavailable', 502);
    });
    let update: GitHubPluginPreview | null = null;
    if (latest) {
      const pkg = await githubPackage(latest, signal);
      if (pkg.manifest.id !== id) throw new GitHubPluginError('plugin_github_origin_mismatch', 409);
      const current = previousPackage(pkg, latest, row)!;
      if (current.order === 0 && pkg.sha256 !== row.sha256) throw new GitHubPluginError('plugin_github_version_not_newer', 409);
      if (current.order > 0) update = githubPreview(pkg, latest, current.previous);
    }
    response.json({ update } satisfies GitHubPluginUpdate);
  }));

  router.post('/', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const plugin = readBrowserPluginPackage(request.body);
    if (!plugin || reservedPluginId(plugin.manifest.id)) { response.status(400).json({ code: 'plugin_package_invalid' }); return; }
    const pkg = preparePackage(plugin);
    const inserted = insertFilePackage.immediate(pkg);
    if (inserted) { response.status(409).json({ code: inserted }); return; }
    response.status(201).json({ manifest: pkg.manifest, sha256: pkg.sha256 });
  });
  router.put('/:id', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const { id } = request.params;
    const previous: unknown = request.body?.sha256;
    const plugin = readBrowserPluginPackage(request.body?.package);
    if (!isPluginId(id) || !plugin || plugin.manifest.id !== id || !isSha256(previous)) {
      response.status(400).json({ code: 'plugin_package_invalid' }); return;
    }
    const pkg = preparePackage(plugin);
    const githubUrl = pkg.sha256 === previous ? find.get(id)?.github_url ?? null : null;
    if (!replacePackage(pkg, previous, githubUrl)) {
      response.status(409).json({ code: 'plugin_conflict' }); return;
    }
    response.json({ manifest: pkg.manifest, sha256: pkg.sha256, ...(githubUrl && { githubUrl }) });
  });
  router.delete('/:id', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const { id } = request.params;
    const sha256: unknown = request.body?.sha256;
    if (!isPluginId(id) || !isSha256(sha256)) { response.status(400).json({ code: 'plugin_package_invalid' }); return; }
    if (!remove.run(id, sha256).changes) { response.status(409).json({ code: 'plugin_conflict' }); return; }
    response.status(204).end();
  });
  return router;
}
