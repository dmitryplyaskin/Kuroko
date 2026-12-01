import type { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readServerPluginPackage, serverPluginApiVersion, serverPluginHostVersion,
  type ServerPluginPackage, type ServerPluginStatus } from '@kuroko/contracts/serverPlugin';
import type { PluginPolicy } from '@kuroko/contracts/pluginPolicy';

export type Installation = { id: string; digest: string; previous_digest: string | null; last_good_digest: string | null; enabled: number; activation_json: string | null };

export function packageDigest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

export function parsePluginArtifact(text: string) {
  const pkg = readServerPluginPackage(JSON.parse(text));
  if (!pkg) throw new Error('Invalid plugin package');
  return { pkg, digest: packageDigest(text) };
}

export function compatiblePackage(pkg: ServerPluginPackage) {
  return pkg.manifest.server.apiVersion === serverPluginApiVersion && Bun.semver.satisfies(serverPluginHostVersion, pkg.manifest.host);
}

export function reservedPluginId(id: string) {
  return id === 'kuroko' || id.startsWith('kuroko.') || id === 'example.meow' || id === 'translation';
}

export function createServerPluginCatalog(db: Database) {
  const all = db.query<Installation & { version: string }, []>(`SELECT installation.*, package.version FROM server_plugin_installations AS installation
    JOIN server_plugin_packages AS package ON package.id = installation.id AND package.digest = installation.digest ORDER BY installation.id`);
  const find = db.query<Installation, [string]>('SELECT * FROM server_plugin_installations WHERE id = ?');
  const findPkg = db.query<{ package_json: string }, [string, string]>('SELECT package_json FROM server_plugin_packages WHERE id = ? AND digest = ?');
  const putPkg = db.query('INSERT OR IGNORE INTO server_plugin_packages (id, digest, version, package_json) VALUES (?, ?, ?, ?)');
  const frontendExists = db.query<{ id: string }, [string]>('SELECT id FROM frontend_plugins WHERE id = ?');
  const insert = db.query('INSERT INTO server_plugin_installations (id, digest) VALUES (?, ?)');
  const update = db.query('UPDATE server_plugin_installations SET digest = ?, previous_digest = ? WHERE id = ?');
  const mark = db.query(`UPDATE server_plugin_installations SET activation_json = ?, last_good_digest = CASE WHEN ? THEN ? ELSE last_good_digest END
    WHERE id = ? AND digest = ?`);
  const setEnabled = db.query('UPDATE server_plugin_installations SET enabled = ? WHERE id = ?');
  const removeInstall = db.query('DELETE FROM server_plugin_installations WHERE id = ?');
  const removePackages = db.query('DELETE FROM server_plugin_packages WHERE id = ?');
  const version = db.query<{ version: number }, [string]>('SELECT version FROM plugin_data_versions WHERE plugin_id = ?');

  function read(id: string, digest: string) {
    const row = findPkg.get(id, digest);
    if (!row || packageDigest(row.package_json) !== digest) throw new Error('Plugin artifact failed integrity check');
    const pkg = parsePluginArtifact(row.package_json).pkg;
    if (pkg.manifest.id !== id || reservedPluginId(id)) throw new Error('Invalid package identity');
    return pkg;
  }

  function expected(id: string, digest: string) {
    const row = find.get(id);
    if (!row || row.digest !== digest) throw new Error('Installed package has changed. Check its current digest.');
    return row;
  }

  return {
    list: () => all.all(), read,
    has: (id: string) => find.get(id) !== null,
    install: db.transaction((text: string, policy: PluginPolicy, expectedDigest?: string) => {
      if (policy.mode !== 'enabled') throw new Error('Server policy does not permit installing or updating packages');
      const { pkg, digest } = parsePluginArtifact(text);
      const { id } = pkg.manifest;
      if (reservedPluginId(id) || frontendExists.get(id)) throw new Error('Plugin ID is already reserved');
      if (!compatiblePackage(pkg)) throw new Error('Server plugin requires a different host or SDK version');
      if ((version.get(id)?.version ?? 0) > pkg.manifest.server.dataVersion) throw new Error('The installed data requires a newer package');
      putPkg.run(id, digest, pkg.manifest.version, text);
      if (expectedDigest === undefined) insert.run(id, digest);
      else {
        const row = expected(id, expectedDigest);
        if (digest !== row.digest) update.run(digest, row.last_good_digest ?? row.previous_digest ?? row.digest, id);
      }
      return { id, digest, version: pkg.manifest.version };
    }).immediate,
    setEnabled: db.transaction((id: string, digest: string, enabled: boolean) => {
      expected(id, digest);
      setEnabled.run(Number(enabled), id);
    }).immediate,
    rollback: db.transaction((id: string, digest: string) => {
      const row = expected(id, digest);
      const target = row.previous_digest;
      if (!target || target === row.digest) throw new Error('No previous package to restore');
      if ((version.get(id)?.version ?? 0) !== read(id, target).manifest.server.dataVersion) {
        throw new Error('The previous package needs a different data version. Restore a matching instance backup.');
      }
      update.run(target, row.digest, id);
    }).immediate,
    dependents(id: string) {
      return all.all().flatMap((row) => {
        try { return Object.hasOwn(read(row.id, row.digest).manifest.dependencies, id) ? [row.id] : []; }
        catch { return []; }
      });
    },
    remove: db.transaction((id: string, digest: string) => {
      expected(id, digest);
      removeInstall.run(id);
      removePackages.run(id);
    }).immediate,
    purge: db.transaction((id: string) => {
      if (reservedPluginId(id) || find.get(id)) throw new Error('Remove the plugin before deleting its data');
      for (const table of ['plugin_account_data', 'plugin_account_secrets', 'plugin_instance_data', 'plugin_chat_cache', 'plugin_data_versions', 'plugin_jobs']) {
        db.run(`DELETE FROM ${table} WHERE plugin_id = ?`, [id]);
      }
    }).immediate,
    mark(row: Installation, status: ServerPluginStatus) {
      mark.run(JSON.stringify({ ...status, digest: row.digest }), Number(status.state === 'active'), row.digest, row.id, row.digest);
    },
  };
}

export type ServerPluginCatalogStore = ReturnType<typeof createServerPluginCatalog>;
