import { expect, test } from 'bun:test';
import type { Realm } from '@kuroko/contracts/realms';
import { defaultWorldSearchSettings } from '@kuroko/contracts/worldSearchSettings';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderKeyStore } from '../../connection/providerKeyStore';
import { openDatabase } from '../../storage/database';
import { createRealmStore } from '../realmStore';
import { readWorldSearchServices } from './config';
import { createWorldSearchManager } from './manager';
import { createWorldSearchSettingsStore } from './settingsStore';

test('indexes only requested worlds and reuses an explicitly selected older model', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'kuroko-manual-index-'));
  const key = randomBytes(32);
  const db = openDatabase(':memory:', key);
  const shutdown = new AbortController();
  let manager: ReturnType<typeof createWorldSearchManager> | undefined;
  const inputs: { model: string; input: string[] }[] = [];
  const release = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const body = await request.json() as { model: string; input: string[] };
    inputs.push({ model: body.model, input: body.input });
    if (inputs.length === 1) {
      begun.resolve();
      await release.promise;
    }
    return Response.json({ embeddings: body.input.map(() => [1, 0]) });
  } });

  try {
    db.exec("INSERT INTO users (username, username_key, password_hash) VALUES ('index-owner', 'index-owner', 'hash')");
    const keys = createProviderKeyStore(db, key);
    const settings = createWorldSearchSettingsStore(db, keys);
    expect(settings.save(1, { ...defaultWorldSearchSettings, enabled: true, model: 'first-model', name: 'First' }, 2)).toBe('saved');
    const firstPreset = settings.get(1)!;
    const store = createRealmStore(db);
    const world: Realm = { specVersion: '0.1.0', id: 'first-world', title: 'Harbor', base: '-', lorebook: [
      { id: 'clinic', title: 'Clinic', content: 'The staff treat injured seafarers.' },
    ] };
    const first = store.create(1, world);
    const second = store.create(1, { ...world, id: 'second-world', lorebook: [{ id: 'dock', title: 'Dock', content: 'Cargo ships unload.' }] });
    if (typeof first === 'string' || typeof second === 'string') throw new Error('Expected saved worlds.');
    const service = createWorldSearchManager(db, store.find, settings, keys, readWorldSearchServices({ OLLAMA_BASE_URL: upstream.url.href }, directory));
    manager = service;
    service.start(shutdown.signal);
    const status = () => service.status(1, store.find(1, first.saved.id)!);
    const search = () => service.search(1, store.find(1, first.saved.id)!, ['Where can someone get medical help?'], shutdown.signal);
    const initial = status()!;
    const secondStatus = manager.status(1, second.saved)!;
    expect(initial.state).toBe('missing');
    expect(await search()).toEqual({ hits: undefined });
    await Bun.sleep(30);
    expect(inputs).toHaveLength(0);

    expect(manager.apply(1, first.saved, { action: 'build', profile: initial.model.profile, revision: initial.revision })).toBe(true);
    await begun.promise;
    expect(manager.apply(1, second.saved, { action: 'build', profile: secondStatus.model.profile, revision: secondStatus.revision })).toBe(true);
    expect(manager.status(1, second.saved)?.job?.status).toBe('queued');
    expect(manager.apply(1, second.saved, { action: 'cancel' })).toBe(true);
    release.resolve();
    async function waitForReady() {
      for (let attempts = 0; attempts < 200; attempts++) {
        if (!status()?.job && status()?.state === 'ready') return;
        await Bun.sleep(10);
      }
      throw new Error('Expected the requested world to be indexed.');
    }
    await waitForReady();
    expect(inputs).toEqual([{ model: 'first-model', input: ['Clinic\nThe staff treat injured seafarers.'] }]);
    expect(manager.status(1, second.saved)?.state).toBe('missing');

    expect(settings.save(1, { ...defaultWorldSearchSettings, enabled: true, model: 'second-model', name: 'Second' }, 2)).toBe('saved');
    expect(settings.removePreset(1, firstPreset.id)).toBe(true);
    const different = status()!;
    expect(different).toMatchObject({ state: 'different', model: { model: 'second-model' }, available: [{ model: 'first-model' }] });
    expect(await search()).toEqual({ hits: undefined });
    expect(inputs).toHaveLength(1);
    expect(manager.apply(1, first.saved, { action: 'use', profile: initial.model.profile, revision: initial.revision })).toBe(true);
    expect(status()).toMatchObject({ state: 'ready', model: { model: 'first-model' } });
    expect(settings.get(1)?.model).toBe('second-model');
    expect(await search()).toMatchObject({ hits: [[{ offset: 0 }]] });
    expect(inputs.at(-1)?.model).toBe('first-model');

    expect(store.save(1, first.saved.id, { revision: 0, realm: { ...world, title: 'Updated harbor' } })).toMatchObject({ revision: 1 });
    expect(status()).toMatchObject({ state: 'stale', model: { model: 'first-model' } });
    expect(manager.apply(1, store.find(1, first.saved.id)!, { action: 'build', profile: initial.model.profile, revision: 0 })).toBe(false);
    const calls = inputs.length;
    expect(manager.apply(1, store.find(1, first.saved.id)!, { action: 'build', profile: initial.model.profile, revision: 1 })).toBe(true);
    await waitForReady();
    expect(inputs).toHaveLength(calls);
  } finally {
    release.resolve();
    shutdown.abort();
    await manager?.close();
    upstream.stop(true);
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
