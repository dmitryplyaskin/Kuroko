import { expect, test } from 'bun:test';
import type { Realm } from '@kuroko/contracts/realms';
import { defaultEmbeddingModels, defaultWorldSearchSettings } from '@kuroko/contracts/worldSearchSettings';
import { ZVecOpen } from '@zvec/zvec';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../../storage/database';
import { createRealmStore } from '../realmStore';
import { createWorldLookup } from '../worldLookup';
import { worldRecordKey } from '../worldRecords';
import { embeddingConnection, readWorldSearchServices, worldSearchConfig } from './config';
import { createWorldEmbeddings } from './embeddings';
import { createWorldVectorIndex } from './vectorIndex';
import { createSemanticWorldSearch, worldScope } from './worldSearch';

test('builds a hybrid index for saved worlds and updates and removes their projections', async () => {
  const db = openDatabase(':memory:', randomBytes(32));
  db.run("INSERT INTO users (username, username_key, password_hash) VALUES ('first', 'first', 'hash'), ('second', 'second', 'hash')");
  const realm: Realm = { specVersion: '0.1.0', id: 'town', title: 'Город', base: '-', lorebook: [
    { id: 'clinic', title: 'Лазурный приют', content: 'Братья лечат раненых моряков.' },
    ...Array.from({ length: 25 }, (_, index) => ({ id: `record-${index}`, title: `Торговый склад ${index}`, content: 'Запасы муки.' })),
  ], characters: [{ id: 'clinic', title: 'Гончар', content: 'Он обжигает глину на рассвете.' }] };
  const store = createRealmStore(db);
  const first = store.create(1, realm);
  const second = store.create(2, { ...realm, lorebook: [{ id: 'clinic', title: 'Чужая лечебница', content: 'Здесь лечат моряков.' }] });
  if (typeof first === 'string' || typeof second === 'string') throw new Error('Expected saved worlds.');
  const directory = mkdtempSync(join(tmpdir(), 'kuroko-world-index-'));
  const embeddingInputs: string[][] = [];
  let embeddingUnavailable = false;
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== '/api/embed') return new Response(null, { status: 404 });
    if (embeddingUnavailable) return new Response(null, { status: 503 });
    const { input } = await request.json() as { input: string[] };
    embeddingInputs.push(input);
    return Response.json({ embeddings: input.map((text) => /помощь|лечат/u.test(text) ? [1, 0] : [0, 1]) });
  } });
  const services = readWorldSearchServices({ OLLAMA_BASE_URL: upstream.url.href }, directory);
  const config = worldSearchConfig(embeddingConnection(defaultWorldSearchSettings, services), 2, 0.5);
  const collectionPath = join(services.indexDirectory, config.collection);
  let index = createWorldVectorIndex(services.indexDirectory);
  try {
    const createSearch = (userId: number) => createSemanticWorldSearch(db, store.find, config, index, userId);
    let semantic = createSearch(1);
    const other = createSearch(2);
    const lookup = createWorldLookup(store.find, { search: async (_, saved, query, signal) => ({ hits: await semantic.search(saved, query, signal) }) });
    const signal = new AbortController().signal;
    const question = 'Куда обращаться за помощью?';
    const search = (query = [question]) => lookup(1, first.saved.id)!.search(query, signal);
    expect(await search()).toEqual({ mode: 'lexical', matches: [] });
    expect(await semantic.indexWorld(first.saved.id, first.saved.revision, signal)).toBe(true);
    expect(await other.indexWorld(second.saved.id, second.saved.revision, signal)).toBe(true);
    expect(await search()).toEqual({ mode: 'hybrid', matches: [{ ref: { entryId: 'clinic' },
      title: 'Лазурный приют', snippet: 'Братья лечат раненых моряков.' }] });
    const clinic = [[{ key: worldRecordKey({ entryId: 'clinic' }), offset: 0 }]];
    expect(await other.search(second.saved, [question], signal)).toEqual(clinic);
    expect(lookup(1, second.saved.id)).toBeUndefined();
    const character = { entryId: 'clinic', source: 'character' as const };
    expect((await search(['Гончар', question])).matches[0]?.ref).toEqual(character);
    expect(lookup(1, first.saved.id)!.getEntries([character]).entries[0]?.content).toBe('Он обжигает глину на рассвете.');
    embeddingUnavailable = true;
    expect(await search(['Гончар'])).toEqual({ mode: 'lexical', matches: [
      { ref: character, title: 'Гончар', snippet: 'Он обжигает глину на рассвете.' },
    ] });
    embeddingUnavailable = false;

    embeddingInputs.length = 0;
    const updated = { ...realm, lorebook: realm.lorebook!.map((entry) => entry.id === 'clinic'
      ? { ...entry, content: 'Братья лечат раненых рыбаков.' } : entry) };
    expect(store.save(1, first.saved.id, { realm: updated, revision: 0 })).toMatchObject({ revision: 1 });
    expect(await search()).toEqual({ mode: 'lexical', matches: [] });
    expect(await semantic.indexWorld(first.saved.id, 1, signal)).toBe(true);
    expect(embeddingInputs).toEqual([['Лазурный приют\nБратья лечат раненых рыбаков.']]);
    expect((await search()).matches[0]?.snippet).toBe('Братья лечат раненых рыбаков.');

    await index.close();
    index = createWorldVectorIndex(services.indexDirectory);
    semantic = createSearch(1);
    expect((await search()).matches[0]?.snippet).toBe('Братья лечат раненых рыбаков.');

    expect(store.delete(1, first.saved.id, 1)).toBe('deleted');
    await index.removeWorld(config.collection, worldScope(1, first.saved.id), signal);
    expect(lookup(1, first.saved.id)).toBeUndefined();
    await index.close();
    const collection = ZVecOpen(collectionPath);
    try {
      expect([...collection.iterDocsSync()]).toHaveLength(2);
    } finally {
      collection.closeSync();
    }

    renameSync(collectionPath, `${collectionPath}-backup`);
    index = createWorldVectorIndex(services.indexDirectory);
    const rebuilt = createSearch(2);
    expect(await rebuilt.search(second.saved, [question], signal)).toBeUndefined();
    expect(await rebuilt.indexWorld(second.saved.id, second.saved.revision, signal)).toBe(true);
    expect(await rebuilt.search(second.saved, [question], signal)).toEqual(clinic);
  } finally {
    await index.close();
    upstream.stop(true);
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('uses the OpenRouter embeddings endpoint and restores the input order', async () => {
  const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    expect(new URL(request.url).pathname).toBe('/api/v1/embeddings');
    expect(request.headers.get('Authorization')).toBe('Bearer test-embedding-key');
    expect(await request.json()).toEqual({ model: 'openai/text-embedding-3-small', input: ['первый', 'второй'], encoding_format: 'float' });
    return Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] });
  } });
  try {
    const services = readWorldSearchServices({ OPENROUTER_BASE_URL: new URL('/api/v1/', upstream.url).href });
    const connection = embeddingConnection({ ...defaultWorldSearchSettings, provider: 'openrouter', model: defaultEmbeddingModels.openrouter },
      services, 'test-embedding-key');
    expect(await createWorldEmbeddings(connection)(['первый', 'второй'], 'query', new AbortController().signal)).toEqual([[1, 0], [0, 1]]);
  } finally {
    upstream.stop(true);
  }
});
