import { afterEach, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import type { GitHubPluginPreview, GitHubPluginUpdate, InstalledFrontendPlugin } from '@kuroko/contracts/frontendPlugin';
import type { PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { openDatabase } from '../storage/database';
import { createFrontendPluginRouter } from './frontendRouter';
import type { GitHubRequest } from './githubArtifact';

const vaultKey = randomBytes(32);
const db = openDatabase(':memory:', vaultKey);
const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve())); db.run('DELETE FROM frontend_plugins'); });
async function start(policy: PluginPolicy, githubRequest?: GitHubRequest) {
  const app = express();
  const requireUser: express.RequestHandler = (req, res, next) => { if (req.get('x-test-user') !== 'yes') res.status(401).end(); else next(); };
  app.use('/plugins', express.json({ limit: '3mb' }), createFrontendPluginRouter(db, policy, requireUser, undefined, githubRequest));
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

test('locale packs use the public data endpoint, keep their language on update and follow plugin policy', async () => {
  const url = await start({ mode: 'enabled', allowlist: [] });
  const localePack = {
    manifest: { ...pkg.manifest, manifestVersion: 3, id: 'example.de', locale: { code: 'DE', label: 'Deutsch', fallback: 'en' } },
    messages: { 'auth.login': 'Anmelden' },
  };
  expect((await install(url, localePack, false)).status).toBe(401);
  expect((await install(url, { ...localePack, code: pkg.code })).status).toBe(400);
  expect((await install(url, { ...localePack, manifest: { ...localePack.manifest, locale: { code: 'EN', label: 'English' } } })).status).toBe(400);
  const installed = await install(url, localePack);
  expect(installed.status).toBe(201);
  const { sha256 } = await installed.json() as { sha256: string };
  const listing = await (await fetch(url)).json() as { plugins: { manifest: { locale: { code: string } }; messages?: object }[] };
  expect(listing.plugins[0]?.manifest.locale.code).toBe('de');
  expect(listing.plugins[0]?.messages).toBeUndefined();
  const duplicate = await install(url, { ...localePack, manifest: { ...localePack.manifest, id: 'example.duplicate' } });
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ code: 'plugin_locale_taken' });
  const path = `/example.de/locale/${sha256}`;
  const dictionary = await fetch(url + path);
  expect(dictionary.headers.get('Content-Type')).toStartWith('application/json');
  expect(await dictionary.json()).toEqual(localePack.messages);
  expect((await fetch(`${url}/example.de/code/${sha256}`)).status).toBe(404);
  const allowed = await start({ mode: 'allowlist', allowlist: ['example.de'] });
  const blocked = await start({ mode: 'disabled', allowlist: [] });
  expect((await fetch(allowed + path)).status).toBe(200);
  expect((await fetch(blocked + path)).status).toBe(404);

  const replace = (value: unknown) => fetch(`${url}/example.de`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': 'yes' },
    body: JSON.stringify({ package: value, sha256 }) });
  expect((await replace({ ...pkg, manifest: { ...pkg.manifest, id: 'example.de' } })).status).toBe(409);
  expect((await replace({ ...localePack, manifest: { ...localePack.manifest, locale: { code: 'fr', label: 'Français' } } })).status).toBe(409);
  const replacement = { ...localePack, manifest: { ...localePack.manifest, version: '2.0.0' }, messages: { 'auth.login': 'Einloggen' } };
  const updated = await replace(replacement);
  expect(updated.status).toBe(200);
  const { sha256: updatedHash } = await updated.json() as { sha256: string };
  expect((await fetch(url + path)).status).toBe(404);
  expect(await (await fetch(`${url}/example.de/locale/${updatedHash}`)).json()).toEqual(replacement.messages);
  const removed = await fetch(`${url}/example.de`, { method: 'DELETE', headers: { 'content-type': 'application/json', 'x-test-user': 'yes' },
    body: JSON.stringify({ sha256: updatedHash }) });
  expect(removed.status).toBe(204);
  expect((await fetch(`${url}/example.de/locale/${updatedHash}`)).status).toBe(404);
});

const githubAsset = (tag: string, repo = 'plugins') => `https://github.com/example/${repo}/releases/download/${tag}/notes.json`;
const githubRelease = (tag: string, asset = githubAsset(tag)) => ({ tag_name: tag, draft: false, prerelease: false,
  assets: [{ name: 'notes.json', browser_download_url: asset }] });

test('reviews, installs and updates a browser plugin from the same GitHub asset', async () => {
  const one = githubAsset('v1');
  const two = githubAsset('v2');
  const secondPackage = { ...pkg, manifest: { ...pkg.manifest, version: '1.10.0', capabilities: ['New action'] } };
  const packages = new Map([[one, pkg], [two, secondPackage], [githubAsset('v2', 'other'), secondPackage]]);
  let latest = 'v1';
  const received: string[] = [];
  const base = await start({ mode: 'enabled', allowlist: [] }, async (url, init) => {
    received.push(url.href);
    expect(init.redirect).toBe('manual');
    if (url.href === 'https://api.github.com/repos/example/plugins/releases/latest') return Response.json(githubRelease(latest));
    const artifact = packages.get(url.href);
    return artifact ? Response.json(artifact) : new Response(null, { status: 404 });
  });
  const preview = (url: string, authenticated = true) => install(`${base}/github/preview`, { url }, authenticated);
  const confirm = (candidate: GitHubPluginPreview['candidate'], previousSha256?: string) =>
    install(`${base}/github`, { url: candidate.githubUrl, sha256: candidate.sha256, previousSha256 });
  const check = () => fetch(`${base}/example.notes/github-update`, { headers: { 'x-test-user': 'yes' } });
  expect((await preview(one, false)).status).toBe(401);
  expect((await preview('https://github.com/example/plugins/releases/latest/download/notes.json')).status).toBe(400);
  expect((await preview('https://github.com/example/plugins/releases/download/v1/dir%2Fnotes.json')).status).toBe(400);
  expect(received).toEqual([]);

  const { candidate } = await (await preview(one)).json() as GitHubPluginPreview;
  expect(candidate).toMatchObject({ githubUrl: one, manifest: pkg.manifest });
  expect(await (await fetch(base)).json()).toEqual({ plugins: [] });
  packages.set(one, { ...pkg, code: `${pkg.code}\n// edited after review` });
  const changed = await confirm(candidate);
  expect(changed.status).toBe(409);
  expect(await changed.json()).toEqual({ code: 'plugin_github_package_changed' });
  packages.set(one, pkg);
  expect((await confirm(candidate)).status).toBe(201);
  expect(await (await fetch(base)).json()).toEqual({ plugins: [candidate] });
  expect(await (await check()).json()).toEqual({ update: null });
  expect(await (await preview(githubAsset('v2', 'other'))).json()).toEqual({ code: 'plugin_github_origin_mismatch' });

  latest = 'v2';
  const { update } = await (await check()).json() as GitHubPluginUpdate;
  expect(update?.previous).toEqual(candidate);
  expect(update?.candidate).toMatchObject({ githubUrl: two, manifest: secondPackage.manifest });
  expect((await confirm(update!.candidate, '0'.repeat(64))).status).toBe(409);
  expect((await confirm(update!.candidate, candidate.sha256)).status).toBe(200);
  expect(await (await fetch(base)).json()).toEqual({ plugins: [update!.candidate] });
  expect(await (await preview(one)).json()).toEqual({ code: 'plugin_github_version_not_newer' });
  expect(await (await check()).json()).toEqual({ update: null });
});

test('links a file-installed locale pack and rejects a latest release with the wrong asset', async () => {
  const one = githubAsset('v1');
  const dictionary = { manifest: { ...pkg.manifest, id: 'example.locale', manifestVersion: 3,
    locale: { code: 'de', label: 'Deutsch', fallback: 'en' } }, messages: { 'auth.login': 'Anmelden' } };
  const request: GitHubRequest = async (url) => url.hostname === 'api.github.com'
    ? Response.json(githubRelease('v2', githubAsset('v2', 'different-repo'))) : Response.json(dictionary);
  const policy: PluginPolicy = { mode: 'enabled', allowlist: [] };
  const base = await start(policy, request);
  const first = await (await install(base, dictionary)).json() as InstalledFrontendPlugin;
  const { candidate, previous } = await (await install(`${base}/github/preview`, { url: one })).json() as GitHubPluginPreview;
  expect(previous).toEqual(first);
  expect(candidate.sha256).toBe(first.sha256);
  const linked = await install(`${base}/github`, { url: one, sha256: candidate.sha256, previousSha256: first.sha256 });
  expect(linked.status).toBe(200);
  const check = await fetch(`${base}/example.locale/github-update`, { headers: { 'x-test-user': 'yes' } });
  expect(await check.json()).toEqual({ code: 'plugin_github_asset_missing' });

  const allowlist = await start({ mode: 'allowlist', allowlist: ['example.locale'] }, () => { throw new Error('Unexpected GitHub request'); });
  expect((await install(`${allowlist}/github/preview`, { url: one })).status).toBe(403);
  expect((await fetch(`${allowlist}/example.locale/github-update`, { headers: { 'x-test-user': 'yes' } })).status).toBe(403);

  const changed = await fetch(`${base}/example.locale`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-test-user': 'yes' },
    body: JSON.stringify({ sha256: first.sha256, package: { ...dictionary, messages: { 'auth.login': 'Einloggen' } } }) });
  expect(changed.status).toBe(200);
  expect((await changed.json() as InstalledFrontendPlugin).githubUrl).toBeUndefined();
});
