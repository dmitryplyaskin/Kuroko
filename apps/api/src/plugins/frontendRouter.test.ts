import { afterEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import type { PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { openDatabase } from '../storage/database';
import { createFrontendPluginRouter } from './frontendRouter';

const vaultKey = randomBytes(32);
const db = openDatabase(':memory:', vaultKey);
const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve())); db.run('DELETE FROM frontend_plugins'); });
async function start(policy: PluginPolicy) {
  const app = express();
  const requireUser: express.RequestHandler = (req, res, next) => { if (req.get('x-test-user') !== 'yes') res.status(401).end(); else next(); };
  app.use('/plugins', express.json({ limit: '3mb' }), createFrontendPluginRouter(db, policy, requireUser));
  const server = app.listen(0, '127.0.0.1'); servers.push(server); await once(server, 'listening');
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No test address');
  return `http://127.0.0.1:${address.port}/plugins`;
}
const pkg = { manifest: { manifestVersion: 1, apiVersion: 1, id: 'example.notes', version: '1.0.0',
  name: { ru: 'Заметки', en: 'Notes' }, description: { ru: 'Пример', en: 'Example' }, author: 'Author', capabilities: [], dependencies: [] },
  code: 'export function activate() { return {}; }' };
const install = (url: string, value: unknown, authenticated = true) => fetch(url, { method: 'POST',
  headers: { 'content-type': 'application/json', ...(authenticated ? { 'x-test-user': 'yes' } : {}) }, body: JSON.stringify(value) });

test('installation requires a session, validates the package, prevents replacement and uses checksum for removal', async () => {
  const url = await start({ mode: 'enabled', allowlist: [] });
  expect((await install(url, pkg, false)).status).toBe(401);
  expect((await install(url, { ...pkg, manifest: { ...pkg.manifest, id: 'kuroko.core' } })).status).toBe(400);
  const installed = await install(url, pkg); expect(installed.status).toBe(201);
  const { sha256 } = await installed.json() as { sha256: string };
  expect(sha256).toMatch(/^[a-f0-9]{64}$/);
  expect((await install(url, pkg)).status).toBe(409);
  const replacement = { ...pkg, manifest: { ...pkg.manifest, version: '1.0.1' }, code: pkg.code + '\n// updated' };
  const replace = (hash: string) => fetch(`${url}/example.notes`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': 'yes' }, body: JSON.stringify({ package: replacement, sha256: hash }) });
  expect((await replace('0'.repeat(64))).status).toBe(409);
  const updated = await replace(sha256); expect(updated.status).toBe(200);
  const updatedHash = (await updated.json() as { sha256: string }).sha256;
  expect(updatedHash).not.toBe(sha256);
  expect((await fetch(`${url}/example.notes/code/${sha256}`)).status).toBe(404);

  const listing = await (await fetch(url)).json() as { plugins: Array<Record<string, unknown>> };
  expect(listing.plugins[0]?.code).toBeUndefined();
  expect((await fetch(`${url}/example.notes/code/${updatedHash}`)).status).toBe(200);
  const remove = (hash: string) => fetch(`${url}/example.notes`, { method: 'DELETE', headers: { 'content-type': 'application/json', 'x-test-user': 'yes' }, body: JSON.stringify({ sha256: hash }) });
  expect((await remove('0'.repeat(64))).status).toBe(409);
  expect((await remove(sha256)).status).toBe(409);
  expect((await remove(updatedHash)).status).toBe(204);
});

test('owner policy blocks installation, removal and serving unapproved plugin code', async () => {
  const open = await start({ mode: 'enabled', allowlist: [] });
  const installed = await install(open, pkg); const { sha256 } = await installed.json() as { sha256: string };
  const blocked = await start({ mode: 'disabled', allowlist: [] });
  expect((await install(blocked, pkg)).status).toBe(403);
  expect((await fetch(`${blocked}/example.notes/code/${sha256}`)).status).toBe(404);
  const allow = await start({ mode: 'allowlist', allowlist: ['example.notes'] });
  expect((await install(allow, pkg)).status).toBe(403);
  expect((await fetch(`${allow}/example.notes/code/${sha256}`)).status).toBe(200);
  const deny = await start({ mode: 'allowlist', allowlist: [] });
  expect((await fetch(`${deny}/example.notes/code/${sha256}`)).status).toBe(404);
});
