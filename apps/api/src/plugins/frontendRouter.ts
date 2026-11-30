import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { Router, type RequestHandler } from 'express';
import { isPluginId, permitsExternalPlugin, type PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { readFrontendPluginPackage, type FrontendPluginManifest } from '@kuroko/contracts/frontendPlugin';

type Row = { id: string; manifest_json: string; code: string; sha256: string };

export function createFrontendPluginRouter(db: Database, policy: PluginPolicy, requireUser: RequestHandler) {
  const router = Router();
  const list = db.query<Row, []>('SELECT id, manifest_json, code, sha256 FROM frontend_plugins ORDER BY id');
  const find = db.query<Row, [string]>('SELECT id, manifest_json, code, sha256 FROM frontend_plugins WHERE id = ?');
  const insert = db.query('INSERT INTO frontend_plugins (id, manifest_json, code, sha256, installed_at) VALUES (?, ?, ?, ?, ?)');
  const update = db.query('UPDATE frontend_plugins SET manifest_json = ?, code = ?, sha256 = ?, installed_at = ? WHERE id = ? AND sha256 = ?');
  const remove = db.query('DELETE FROM frontend_plugins WHERE id = ? AND sha256 = ?');
  router.get('/', (_request, response) => {
    const plugins = list.all().map(({ manifest_json, sha256 }) => ({ manifest: JSON.parse(manifest_json) as FrontendPluginManifest, sha256 }));
    response.json({ plugins });
  });
  router.get('/:id/code/:sha256', (request, response) => {
    const { id, sha256 } = request.params;
    if (!isPluginId(id) || !permitsExternalPlugin(policy, id)) { response.status(404).end(); return; }
    const plugin = find.get(id);
    if (!plugin || plugin.sha256 !== sha256) { response.status(404).end(); return; }
    response.type('application/javascript').set('Cache-Control', 'no-store').send(plugin.code);
  });
  router.post('/', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const plugin = readFrontendPluginPackage(request.body);
    if (!plugin || (plugin.manifest.id.startsWith('kuroko.') || plugin.manifest.id === 'example.meow')) { response.status(400).json({ code: 'plugin_package_invalid' }); return; }
    const { manifest, code } = plugin;
    if (find.get(manifest.id)) { response.status(409).json({ code: 'plugin_already_installed' }); return; }
    const manifestJson = JSON.stringify(manifest);
    const sha256 = createHash('sha256').update(manifestJson).update('\0').update(code).digest('hex');
    insert.run(manifest.id, manifestJson, code, sha256, Date.now());
    response.status(201).json({ manifest, sha256 });
  });
  router.put('/:id', requireUser, (request, response) => {
    if (policy.mode !== 'enabled') { response.status(403).json({ code: 'plugin_install_disabled' }); return; }
    const { id } = request.params;
    const previous: unknown = request.body?.sha256;
    const plugin = readFrontendPluginPackage(request.body?.package);
    if (!isPluginId(id) || !plugin || plugin.manifest.id !== id || typeof previous !== 'string' || !/^[a-f0-9]{64}$/.test(previous)) {
      response.status(400).json({ code: 'plugin_package_invalid' }); return;
    }
    const manifestJson = JSON.stringify(plugin.manifest);
    const sha256 = createHash('sha256').update(manifestJson).update('\0').update(plugin.code).digest('hex');
    if (!update.run(manifestJson, plugin.code, sha256, Date.now(), id, previous).changes) {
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
