import { expect, spyOn, test } from 'bun:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createApp } from '../app';
import { createAccountStore } from '../auth/accountStore';
import { encryptSecret } from '../connection/providerKeyStore';
import { openDatabase } from '../storage/database';
import { defaultTranslationSettings, translationInputTransform } from '@kuroko/contracts/translation';
import type { ServerPluginCatalog, ServerPluginPackage } from '@kuroko/contracts/serverPlugin';
import type { InstalledFrontendPlugin } from '@kuroko/contracts/frontendPlugin';
import type { SavedChat } from '@kuroko/contracts/chat';
import type { ActiveChatInstruction } from '@kuroko/contracts/instructions';
import { defaultConnectionSettings } from '@kuroko/contracts/connectionSettings';
import type { PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { createServerPluginCatalog } from './catalog';
import { runServerPluginCommand } from './cli';
import { createPluginData } from './data';
import { deadline } from './deadline';
import { readGitHubPluginArtifact } from './githubArtifact';
import { createPluginJobs } from './jobs';
import type { Server } from 'node:http';

const enabled: PluginPolicy = { mode: 'enabled', allowlist: [] };
const disabled: PluginPolicy = { mode: 'disabled', allowlist: [] };
const id = 'example.normalize';

test('limits GitHub package downloads to release assets and enforces the streaming size limit', async () => {
  const source = 'https://github.com/example/demo/releases/download/v1.0.0/plugin.json';
  const asset = 'https://release-assets.githubusercontent.com/assets/plugin';
  const visited: string[] = [];
  const read = (limit: number, redirect = asset) => readGitHubPluginArtifact(source, limit, async (url, init) => {
    visited.push(url.hostname);
    expect(init.redirect).toBe('manual');
    return url.hostname === 'github.com' ? new Response(null, { status: 302, headers: { Location: redirect } }) : new Response('package');
  });
  expect(await read(20)).toBe('package');
  expect(visited).toEqual(['github.com', 'release-assets.githubusercontent.com']);
  await expect(read(1)).rejects.toThrow('too large');
  await expect(read(20, 'https://example.org/plugin.json')).rejects.toThrow('Unexpected GitHub asset redirect');
  await expect(read(20, 'https://github.com/other/demo/releases/download/v1.0.0/plugin.json')).rejects.toThrow('Unexpected GitHub asset redirect');
  await expect(readGitHubPluginArtifact('https://github.com/example/demo/releases/latest/download/plugin.json', 20, async () => {
    throw new Error('Unexpected network request');
  })).rejects.toThrow('pinned to a tag');
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'kuroko-server-plugin-test-'));
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  const store = createAccountStore(db);
  function user(name: string) {
    store.createUser(name, 'test');
    const account = store.findAccount(name)!;
    return { id: account.id, cookie: `__Host-kuroko_session=${store.issueSession(account, Date.now() + 600_000)!}` };
  }
  const owner = user('owner');
  const other = user('other');
  let server: Server | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  let base = '';
  async function stop() {
    if (!server) return;
    const current = server;
    server = undefined;
    await new Promise<void>((resolve) => current.close(() => resolve()));
    await app?.serverPlugins.stop();
  }
  return { db, vaultKey, owner, other, catalog: createServerPluginCatalog(db),
    async boot(policy: PluginPolicy, disabledBuiltins: string[] = [], importTimeoutMs?: number) {
      await stop();
      app = createApp({ db, vaultKey, secureCookie: true, pluginPolicy: enabled, serverPlugins: { policy, artifactDir: dir, disabledBuiltins, importTimeoutMs } });
      await app.serverPlugins.ready;
      server = app.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api`;
    },
    request(path: string, method = 'GET', body?: object, cookie = owner.cookie) {
      return fetch(base + path, { method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Kuroko-Request': '1' },
        body: body && JSON.stringify(body) });
    },
    async status(pluginId = id) {
      const catalog = await (await fetch(`${base}/server-plugins`)).json() as ServerPluginCatalog;
      return catalog.plugins.find((plugin) => plugin.id === pluginId);
    },
    async cleanup() { await stop(); db.close(); await rm(dir, { recursive: true, force: true }); },
  };
}

function artifact(server: string, pluginId = id, version = '1.0.0', dataVersion = 0, dependencies = {}, frontend?: string): ServerPluginPackage {
  return { manifest: { manifestVersion: 2, id: pluginId, version, host: '^1.0.0', author: 'Test',
    name: { ru: 'Тест', en: 'Test' }, description: { ru: 'Тестовый плагин', en: 'Test package' }, capabilities: [], dependencies,
    server: { apiVersion: 1, dataVersion }, ...(frontend && { frontend: { apiVersion: 1 } }) }, server, frontend };
}

test('checks a GitHub release for a server plugin without replacing the installed package', async () => {
  const db = openDatabase(':memory:', randomBytes(32));
  try {
    const catalog = createServerPluginCatalog(db);
    const original = catalog.install(JSON.stringify(artifact('export {}')), enabled);
    const source = 'https://github.com/example/demo/releases/download/v1/normalize.json';
    const latest = 'https://github.com/example/demo/releases/download/v2/normalize.json';
    const next = artifact('export {}', id, '2.0.0');
    const result = await runServerPluginCommand(db, enabled, ['check-update', id, source], async (url) => {
      if (url.href === 'https://api.github.com/repos/example/demo/releases/latest') return Response.json({
        tag_name: 'v2', draft: false, prerelease: false, assets: [{ name: 'normalize.json', browser_download_url: latest }],
      });
      expect(url.href).toBe(latest);
      return Response.json(next);
    });
    expect(result).toMatchObject({ id, currentDigest: original.digest, currentVersion: '1.0.0',
      update: { manifest: next.manifest, artifact: latest, hostCompatible: true, digest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(catalog.list()[0]?.digest).toBe(original.digest);
  } finally { db.close(); }
});

test('continues a plugin queue after a handler misses its deadline and ignores its late result', async () => {
  const vaultKey = randomBytes(32);
  const db = openDatabase(':memory:', vaultKey);
  const accounts = createAccountStore(db);
  accounts.createUser('plugin-job-owner', 'test');
  const { id: userId } = accounts.findAccount('plugin-job-owner')!;
  const data = createPluginData(db, vaultKey, id);
  const jobs = createPluginJobs(db);
  const shutdown = new AbortController();
  const timeout = new AbortController();
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const timeoutMock = spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
  const started = Promise.withResolvers<AbortSignal>();
  const lateResult = Promise.withResolvers<void>();
  const next = Promise.withResolvers<void>();
  jobs.enqueue(id, 'slow', userId, null);
  jobs.enqueue(id, 'next', userId, null);
  const drain = jobs.start(id, {
    slow(_payload, { signal }) { started.resolve(signal); return lateResult.promise; },
    next() { next.resolve(); },
  }, shutdown.signal, (owner, signal) => ({
    userId: owner, signal, data: data.account(owner, signal), findChat: () => null, renderChatTemplate: () => '', enqueue: () => {},
  }));
  try {
    const signal = await deadline(started.promise, originalTimeout(3000));
    timeoutMock.mockRestore();
    timeout.abort();
    await deadline(next.promise, originalTimeout(3000));
    expect(signal.aborted).toBe(true);
    lateResult.resolve();
    await Bun.sleep(0);
    expect(db.query('SELECT name, attempts, lease FROM plugin_jobs').all()).toEqual([{ name: 'slow', attempts: 1, lease: null }]);
  } finally {
    timeoutMock.mockRestore();
    shutdown.abort();
    lateResult.resolve();
    await drain();
    db.close();
  }
});

test('installs a bundled package, isolates data, dispatches a tool and job, and preserves data through rollback and removal', async () => {
  const env = await fixture();
  try {
    const entry = fileURLToPath(new URL('../../../../examples/plugins/server-example.ts', import.meta.url));
    const build = await Bun.build({ entrypoints: [entry], target: 'bun' });
    const code = await build.outputs[0]!.text();
    const frontend = 'export function activate() { return {}; }';
    const first = artifact(code, id, '1.0.0', 1, {}, frontend);
    expect(() => env.catalog.install(JSON.stringify(first), disabled)).toThrow();
    const installed = env.catalog.install(JSON.stringify(first), enabled);
    await env.boot(disabled);
    expect((await env.status())?.state).toBe('blocked');
    expect((await env.request(`/plugins/${id}/settings`)).status).toBe(404);
    await env.boot(enabled);
    expect(await env.status()).toMatchObject({ state: 'active', activeVersion: '1.0.0' });
    expect((await env.request(`/plugins/${id}/settings`, 'GET', undefined, '')).status).toBe(401);
    const { plugins } = await (await env.request('/frontend-plugins')).json() as { plugins: InstalledFrontendPlugin[] };
    const companion = plugins[0]!;
    expect(companion).toMatchObject({ managedByServer: true, manifest: { id } });
    expect(await (await env.request(`/frontend-plugins/${id}/code/${companion.sha256}`)).text()).toBe(frontend);
    expect((await env.request(`/frontend-plugins/${id}`, 'DELETE', { sha256: companion.sha256 })).status).toBe(409);
    expect((await env.request(`/plugins/${id}/settings`, 'PUT', { enabled: true })).status).toBe(200);
    expect(await (await env.request(`/plugins/${id}/settings`, 'GET', undefined, env.other.cookie)).json()).toEqual({ enabled: false, lastRevision: null });
    const chat = await (await env.request('/chats', 'POST')).json() as SavedChat;
    const path = `/chats/${chat.id}`;
    const draft = { id: 1, role: 'user', text: 'Open   the gate', time: Date.now() };
    expect(await (await env.request(`${path}/prepare-input`, 'POST', { id: `${id}.spaces`, revision: 0, text: draft.text })).json())
      .toEqual({ text: 'Open the gate' });
    const save = await (await env.request(path, 'PUT', { revision: 0, messages: [draft], inputTransform: { id: `${id}.spaces`, messageId: 1 } })).json() as SavedChat;
    expect(save.messages[0]).toMatchObject({ text: draft.text, modelText: 'Open the gate', inputTransformId: `${id}.spaces` });
    const prompt = await (await env.request(`${path}/reply-prompt`, 'POST', { revision: save.revision })).json() as ActiveChatInstruction;
    expect(prompt.pluginTools?.[0]?.name).toBe('example_normalize_spaces');
    const tool = { chatId: chat.id, id: 'model-1', recordId: 'call-1', name: 'example_normalize_spaces', arguments: { text: 'A    B' } };
    expect(await (await env.request('/server-plugins/tool-calls', 'POST', tool)).json()).toMatchObject({
      entry: { id: 'call-1', result: { text: 'A B' } }, message: { callId: 'model-1', content: { text: 'A B' } },
    });
    expect((await env.request('/server-plugins/tool-calls', 'POST', tool, env.other.cookie)).status).toBe(404);
    for (let index = 0; index < 15; index++) {
      const data = await (await env.request(`/plugins/${id}/settings`)).json() as { lastRevision: number | null };
      if (data.lastRevision === save.revision) break;
      await Bun.sleep(75);
    }
    expect(await (await env.request(`/plugins/${id}/settings`)).json()).toEqual({ enabled: true, lastRevision: save.revision });
    expect((await env.request(`/plugins/${id}/settings`, 'PUT', { enabled: true }, env.other.cookie)).status).toBe(200);
    env.db.run('DELETE FROM users WHERE id = ?', [env.other.id]);
    expect(env.db.query('SELECT * FROM plugin_account_data WHERE user_id = ?').all(env.other.id)).toHaveLength(0);

    const badCode = `export const migrations = [{version: 2, run(data) { data.set('format', 2); }}];
      export function activate() { return {routes: [{method: 'GET', path: '/partial', run() { return {body: 42}; }},
      {method: 'GET', path: '/partial', run() { return {body: 42}; }}]}; }`;
    const bad = env.catalog.install(JSON.stringify(artifact(badCode, id, '1.1.0', 2)), enabled, installed.digest);
    expect(await env.status()).toMatchObject({ activeVersion: '1.0.0', version: '1.1.0', pendingRestart: true });
    await env.boot(enabled);
    expect(await env.status()).toMatchObject({ state: 'failed', reason: 'registration' });
    expect(env.db.query('SELECT version FROM plugin_data_versions WHERE plugin_id = ?').get(id)).toEqual({ version: 1 });
    expect((await env.request(`/plugins/${id}/partial`)).status).toBe(404);
    expect((await env.request('/health')).status).toBe(200);
    env.catalog.rollback(id, bad.digest);
    await env.boot(enabled);
    expect((await env.status())?.activeVersion).toBe('1.0.0');
    const updatedCode = code.replace('export {', `migrations.push({version: 2, run(data) { data.set('format', 2); }});
      export {`);
    const updated = env.catalog.install(JSON.stringify(artifact(updatedCode, id, '2.0.0', 2, {}, frontend)), enabled, installed.digest);
    await env.boot(enabled);
    expect(await env.status()).toMatchObject({ state: 'active', activeVersion: '2.0.0' });
    expect(await (await env.request(`/plugins/${id}/settings`)).json()).toEqual({ enabled: true, lastRevision: save.revision });
    expect(() => env.catalog.rollback(id, updated.digest)).toThrow('different data version');
    env.catalog.setEnabled(id, updated.digest, false);
    await env.boot(enabled);
    expect((await env.status())?.state).toBe('disabled');
    expect((await env.request(`${path}/prepare-input`, 'POST', { id: `${id}.spaces`, revision: save.revision, text: draft.text })).status).toBe(409);
    expect(await (await env.request(`${path}/reply-prompt`, 'POST', { revision: save.revision })).json()).toMatchObject({
      messages: [{ role: 'user', content: 'Open the gate' }],
    });
    env.catalog.remove(id, updated.digest);
    expect(env.db.query('SELECT * FROM plugin_account_data WHERE plugin_id = ?').all(id)).not.toHaveLength(0);
    env.catalog.purge(id);
    expect(env.db.query('SELECT * FROM plugin_account_data WHERE plugin_id = ?').all(id)).toHaveLength(0);
  } finally { await env.cleanup(); }
});

test('keeps the core alive and only imports installed packages with satisfied dependencies and policy', async () => {
  const env = await fixture();
  const imports: string[] = [];
  const global = globalThis as typeof globalThis & { pluginTestImports?: string[] };
  global.pluginTestImports = imports;
  try {
    const install = (pluginId: string, dependencies = {}) => env.catalog.install(JSON.stringify(artifact(
      `globalThis.pluginTestImports.push(${JSON.stringify(pluginId)}); export function activate() { return {}; }`, pluginId, '1.0.0', 0, dependencies)), enabled);
    install('example.a', { 'example.b': '^1.0.0' });
    install('example.b', { 'example.a': '^1.0.0' });
    install('example.missing', { 'example.unknown': '*' });
    install('example.denied');
    install('example.allowed');
    install('example.version', { 'example.allowed': '^2.0.0' });
    await env.boot({ mode: 'allowlist', allowlist: ['example.a', 'example.b', 'example.missing', 'example.allowed', 'example.version'] });
    expect(imports).toEqual(['example.allowed']);
    expect((await env.status('example.denied'))?.state).toBe('blocked');
    expect((await env.status('example.missing'))?.state).toBe('dependency_unavailable');
    expect((await env.status('example.a'))?.reason).toBe('cycle');
    expect((await env.status('example.version'))?.reason).toBe('dependency');
    expect((await env.request('/health')).status).toBe(200);
  } finally { delete global.pluginTestImports; await env.cleanup(); }
});

test('a stalled import does not activate its dependents or prevent loading an independent package', async () => {
  const env = await fixture();
  try {
    env.catalog.install(JSON.stringify(artifact('await Bun.sleep(1000); export function activate() { return {}; }', 'example.slow')), enabled);
    env.catalog.install(JSON.stringify(artifact('export function activate() { return {}; }', 'example.dependent', '1.0.0', 0, { 'example.slow': '*' })), enabled);
    env.catalog.install(JSON.stringify(artifact('export function activate() { return {}; }', 'example.fast')), enabled);
    await env.boot(enabled, [], 100);
    expect((await env.status('example.slow'))?.reason).toBe('load');
    expect((await env.status('example.dependent'))?.state).toBe('dependency_unavailable');
    expect((await env.status('example.fast'))?.state).toBe('active');
  } finally { await env.cleanup(); }
});

test('migrates existing translation secrets and rejects revision conflicts while preserving chats after disabling', async () => {
  const env = await fixture();
  try {
    const userId = env.owner.id;
    const settings = defaultTranslationSettings();
    const legacyKey = 'sample-key-that-must-remain-encrypted';
    env.db.run('INSERT INTO translation_settings VALUES (?, ?, ?)', [userId, JSON.stringify(settings), 4]);
    env.db.run('INSERT INTO translation_keys VALUES (?, ?, ?)', [userId, 'deepl', encryptSecret(env.vaultKey, userId, 'translation:deepl', legacyKey)]);
    await env.boot(disabled);
    const response = await env.request('/plugins/translation/settings');
    expect(await response.json()).toMatchObject({ revision: 4, keys: ['deepl'] });
    expect(env.db.query('SELECT * FROM translation_keys').all()).toEqual([]);
    expect(env.db.query('SELECT * FROM plugin_account_secrets WHERE plugin_id = ?').all(translationInputTransform)).toHaveLength(1);
    const chat = await (await env.request('/chats', 'POST')).json() as SavedChat;
    const path = `/chats/${chat.id}`;
    const draft = { id: 1, role: 'user', text: 'Открываю ворота', time: Date.now() };
    const inputTransform = { id: translationInputTransform, messageId: 1, preparedText: 'Open the gate', transformRevision: 3 };
    const rejected = await env.request(path, 'PUT', { revision: 0, messages: [draft], inputTransform });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({ code: 'plugin_settings_conflict' });
    const saved = await (await env.request(path, 'PUT', { revision: 0, messages: [draft], inputTransform: { ...inputTransform, transformRevision: 4 } })).json() as SavedChat;
    await env.boot(disabled, [translationInputTransform]);
    expect((await env.status(translationInputTransform))?.state).toBe('disabled');
    expect((await env.request('/plugins/translation/settings')).status).toBe(404);
    expect(await (await env.request(`${path}/reply-prompt`, 'POST', { revision: saved.revision })).json()).toMatchObject({ messages: [{ role: 'user', content: 'Open the gate' }] });
    await env.boot(disabled);
    expect(await (await env.request('/plugins/translation/settings')).json()).toMatchObject({ revision: 4, keys: ['deepl'] });
  } finally { await env.cleanup(); }
});

test('cancels a running plugin route when its account is deleted', async () => {
  const env = await fixture();
  const password = 'example-long-passphrase';
  try {
    env.db.run('UPDATE users SET password_hash = ? WHERE id = ?', [
      await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 8192, timeCost: 1 }), env.other.id,
    ]);
    env.catalog.install(JSON.stringify(artifact(`export function activate() { return { routes: [
      { method: 'GET', path: '/wait', async run({ data, signal }) {
        data.set('waiting', true);
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        signal.throwIfAborted();
        return { body: { ok: true } };
      } },
      { method: 'GET', path: '/waiting', run({ data }) { return { body: { waiting: data.get('waiting') === true } }; } },
    ] }; }`)), enabled);
    await env.boot(enabled);
    const pending = env.request(`/plugins/${id}/wait`, 'GET', undefined, env.other.cookie);
    let waiting = false;
    for (let attempt = 0; attempt < 30 && !waiting; attempt++) {
      const state = await env.request(`/plugins/${id}/waiting`, 'GET', undefined, env.other.cookie);
      waiting = (await state.json() as { waiting: boolean }).waiting;
      if (!waiting) await Bun.sleep(20);
    }
    expect(waiting).toBe(true);
    const deleted = await env.request('/auth/account', 'DELETE', { username: 'other', currentPassword: password }, env.other.cookie);
    expect(deleted.status).toBe(204);
    expect((await deadline(pending, AbortSignal.timeout(1000))).status).toBe(504);
    expect(createAccountStore(env.db).createUser('replacement', 'test')!.id).toBeGreaterThan(env.other.id);
  } finally { await env.cleanup(); }
});

test('runs the same plugin tool in GM and subagent model loops with separate model output', async () => {
  const env = await fixture();
  const fetchRequest = fetch;
  let mocked: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>> | undefined;
  try {
    env.catalog.install(JSON.stringify(artifact(`export function activate() { return {tools: [{
      declaration: {name: 'plugin_test_tool', parameters: {type: 'object'}}, available: () => true,
      run: () => ({result: 'public tool output', modelResult: 'model tool output'})
    }]}; }`)), enabled);
    await env.boot(enabled);
    const key = await (await env.request('/settings/connection/keys/openai', 'POST', { name: 'Mock', apiKey: 'dummy-test-key' })).json() as { id: string };
    const { activePresetId } = await (await env.request('/settings/connection/presets', 'POST', {
      name: 'Mock', provider: 'openai', keyId: key.id, settings: { ...defaultConnectionSettings, model: 'test-model', contextTokens: 12 },
    })).json() as { activePresetId: string };
    await env.request('/settings/tools/subagent', 'PUT', { enabled: true });
    await env.request('/settings/tools/subagent-connection', 'PUT', { presetId: activePresetId });
    const chat = await (await env.request('/chats', 'POST')).json() as SavedChat;
    const path = `/chats/${chat.id}`;
    const saved = await (await env.request(path, 'PUT', { revision: chat.revision, gmMode: true,
      messages: [{ id: 1, role: 'user', text: 'Test', time: Date.now() }] })).json() as SavedChat;
    const invocations: boolean[] = [];
    mocked = spyOn(globalThis, 'fetch').mockImplementation(Object.assign((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (String(input).startsWith('http://127.0.0.1:')) return fetchRequest(input, init);
      const request = JSON.parse(String(init?.body)) as { stream: boolean; messages: { role: string; content: string }[]; tools: { function: { name: string } }[] };
      expect(request.tools.some(({ function: tool }) => tool.name === 'plugin_test_tool')).toBe(true);
      const toolResult = request.messages.findLast(({ role }) => role === 'tool');
      if (toolResult) {
        expect(toolResult.content).toBe('model tool output');
        invocations.push(request.stream === true);
      }
      const tool = { id: 'provider_tool', function: { name: toolResult ? 'publishScene' : 'plugin_test_tool',
        arguments: toolResult ? '{"text":"Public scene"}' : '{}' } };
      if (request.stream) {
        const frame = { choices: [{ delta: { tool_calls: [{ index: 0, ...tool }] }, finish_reason: 'tool_calls' }] };
        return Promise.resolve(new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }));
      }
      return Promise.resolve(Response.json({ choices: [toolResult ? { message: { content: 'Subagent result' }, finish_reason: 'stop' }
        : { message: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] }));
    }, { preconnect: fetchRequest.preconnect }));
    const gm = await env.request(`${path}/gm-reply`, 'POST', { revision: saved.revision });
    expect(gm.status).toBe(200);
    const delegated = await env.request('/llm/delegate', 'POST', { task: 'Check the tool', chatId: chat.id });
    expect(await delegated.json()).toMatchObject({ result: { answer: 'Subagent result' }, toolCalls: [{ name: 'plugin_test_tool', result: 'public tool output' }] });
    expect(invocations).toEqual([true, false]);
  } finally { mocked?.mockRestore(); await env.cleanup(); }
});
