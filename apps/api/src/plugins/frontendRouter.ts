import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { Router, type RequestHandler } from 'express';
import { isPluginId, permitsExternalPlugin, type PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { browserPluginPayload, readBrowserPluginPackage, type BrowserPluginManifest, type FrontendPluginManifest,
  type InstalledFrontendPlugin } from '@kuroko/contracts/frontendPlugin';
import { reservedPluginId, packageDigest } from './catalog';
import type { createServerPluginRuntime } from './runtime';

type Row = { id: string; manifest_json: string; code: string; sha256: string; locale: string | null };

export function createFrontendPluginRouter(db: Database, policy: PluginPolicy, requireUser: RequestHandler,
  server?: Pick<ReturnType<typeof createServerPluginRuntime>, 'activePackages' | 'catalog'>) {
  const router = Router();
  const list = db.query<Pick<Row, 'manifest_json' | 'sha256'>, []>('SELECT manifest_json, sha256 FROM frontend_plugins ORDER BY id');
  const find = db.query<Row, [string]>('SELECT id, manifest_json, code, sha256, locale FROM frontend_plugins WHERE id = ?');
  const findLocale = db.query<{ id: string }, [string]>('SELECT id FROM frontend_plugins WHERE locale = ?');
  const insert = db.query('INSERT INTO frontend_plugins (id, manifest_json, code, sha256, installed_at, locale) VALUES (?, ?, ?, ?, ?, ?)');
  const update = db.query('UPDATE frontend_plugins SET manifest_json = ?, code = ?, sha256 = ?, installed_at = ? WHERE id = ? AND sha256 = ? AND locale IS ?');
  const remove = db.query('DELETE FROM frontend_plugins WHERE id = ? AND sha256 = ?');
  function companion(id: string) {
    const pkg = server?.activePackages.get(id);
    if (!pkg?.frontend) return;
    const { manifestVersion: _version, server: _server, frontend: _frontend, host: _host, dependencies, ...metadata } = pkg.manifest;
    const manifest: FrontendPluginManifest = { ...metadata, manifestVersion: 1, apiVersion: 1,
      dependencies: Object.keys(dependencies).filter((dependency) => server?.activePackages.get(dependency)?.frontend) };
    return { manifest, sha256: packageDigest(JSON.stringify([manifest, pkg.frontend])), code: pkg.frontend, locale: null };
  }
  router.get('/', (_request, response) => {
    const plugins: InstalledFrontendPlugin[] = list.all().map(({ manifest_json, sha256 }) => ({ manifest: JSON.parse(manifest_json) as BrowserPluginManifest, sha256 }));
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
  router.post('/', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const plugin = readBrowserPluginPackage(request.body);
    if (!plugin || reservedPluginId(plugin.manifest.id)) { response.status(400).json({ code: 'plugin_package_invalid' }); return; }
    const { manifest } = plugin;
    const payload = browserPluginPayload(plugin);
    const locale = manifest.manifestVersion === 3 ? manifest.locale.code : null;
    const manifestJson = JSON.stringify(manifest);
    const sha256 = createHash('sha256').update(manifestJson).update('\0').update(payload).digest('hex');
    const inserted = db.transaction(() => {
      if (find.get(manifest.id) || server?.catalog.has(manifest.id) || server?.activePackages.has(manifest.id)) return 'plugin_already_installed';
      if (locale && findLocale.get(locale)) return 'plugin_locale_taken';
      insert.run(manifest.id, manifestJson, payload, sha256, Date.now(), locale);
    }).immediate();
    if (inserted) { response.status(409).json({ code: inserted }); return; }
    response.status(201).json({ manifest, sha256 });
  });
  router.put('/:id', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const { id } = request.params;
    const previous: unknown = request.body?.sha256;
    const plugin = readBrowserPluginPackage(request.body?.package);
    if (!isPluginId(id) || !plugin || plugin.manifest.id !== id || typeof previous !== 'string' || !/^[a-f0-9]{64}$/.test(previous)) {
      response.status(400).json({ code: 'plugin_package_invalid' }); return;
    }
    const manifestJson = JSON.stringify(plugin.manifest);
    const payload = browserPluginPayload(plugin);
    const locale = plugin.manifest.manifestVersion === 3 ? plugin.manifest.locale.code : null;
    const sha256 = createHash('sha256').update(manifestJson).update('\0').update(payload).digest('hex');
    if (!update.run(manifestJson, payload, sha256, Date.now(), id, previous, locale).changes) {
      response.status(409).json({ code: 'plugin_conflict' }); return;
    }
    response.json({ manifest: plugin.manifest, sha256 });
  });
  router.delete('/:id', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const { id } = request.params;
    const sha256: unknown = request.body?.sha256;
    if (!isPluginId(id) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) { response.status(400).json({ code: 'plugin_package_invalid' }); return; }
    if (!remove.run(id, sha256).changes) { response.status(409).json({ code: 'plugin_conflict' }); return; }
    response.status(204).end();
  });
  return router;
}
