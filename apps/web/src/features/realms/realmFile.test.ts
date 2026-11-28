import { readRealm } from '@kuroko/contracts/realms';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import { readRealmFile } from './realmFile';
import { readSillyTavernPng, type ImportLabels } from './sillyTavernCard';

const labels: ImportLabels = { start: 'Start', alternateStart: (number) => `Start ${number + 1}`, loreEntry: (number) => `Entry ${number}` };
const data = {
  name: 'Лина', description: 'Механик', personality: 'Любопытная', mes_example: 'Привет!',
  scenario: 'На станции', first_mes: 'Заходи!', alternate_greetings: ['', 'Ты слышал сигнал?'],
  creator: 'Автор', creator_notes: 'Заметки', character_version: '1.0', tags: ['космос', 'космос'],
  character_book: { entries: [
    { id: 0, name: 'Причал', comment: 'Заметка', content: 'Между скалами.', keys: [' Гавань ', '/порт/i', '', 2],
      secondary_keys: ['доки, склад', 'Гавань'], enabled: false, insertion_order: 20 },
    { id: 0, comment: 'Старый маяк', content: 'Горит даже днём.' },
    { content: 'Скрытый вход', keys: ['Северный склон'] },
    { content: 'Запись без названия' },
    { name: 'Без текста', content: '  ' },
    null,
  ] },
  system_prompt: 'Системный промпт',
};

test('imports SillyTavern JSON with linked starts, lore text, and trigger keys as tags', async () => {
  const card = { spec: 'chara_card_v2', spec_version: '2.0', data };
  const result = await readRealmFile(new File([JSON.stringify(card)], 'lina.json'), labels);
  assert.equal(result.source, 'sillytavern');
  const { realm } = result;
  assert.deepEqual(readRealm(realm), { realm });
  assert.equal(realm.title, 'Лина');
  assert.equal(realm.base, '-');
  assert.equal(realm.characters?.[0]?.content, 'Механик\n\nЛюбопытная\n\nПривет!');
  assert.deepEqual(realm.starts?.map(({ greeting, scenario, characterIds }) => ({ greeting, scenario, characterIds })), [
    { greeting: 'Заходи!', scenario: 'На станции', characterIds: [realm.characters?.[0]?.id] },
    { greeting: 'Ты слышал сигнал?', scenario: 'На станции', characterIds: [realm.characters?.[0]?.id] },
  ]);
  assert.deepEqual(realm.tags, ['космос']);
  assert.equal(realm.author, 'Автор');
  assert.equal(realm.authorNotes, 'Заметки');
  assert.equal(realm.version, '1.0');
  assert.deepEqual(realm.lorebook?.map(({ id, ...entry }) => {
    assert.ok(id);
    return entry;
  }), [
    { title: 'Причал', content: 'Между скалами.', tags: ['Гавань', '/порт/i', 'доки, склад'] },
    { title: 'Старый маяк', content: 'Горит даже днём.' },
    { title: 'Северный склон', content: 'Скрытый вход', tags: ['Северный склон'] },
    { title: 'Entry 4', content: 'Запись без названия' },
  ]);
  assert.ok(!JSON.stringify(realm).includes(data.system_prompt));
});

test('keeps native Realm imports and recognizes flat SillyTavern cards with a scenario-only start', async () => {
  const native = { specVersion: '0.1.0', id: 'r1', title: 'Kuroko', base: 'World', variables: [
    { name: 'difficulty', value: 4 }, { name: 'night', value: true }, { name: 'routes', value: ['sea', 'forest'] },
  ] };
  assert.deepEqual(await readRealmFile(new File([JSON.stringify(native)], 'realm.json'), labels), { source: 'kuroko', realm: native });
  const flat = { name: 'Лина', scenario: 'На станции' };
  const { realm } = await readRealmFile(new File([JSON.stringify(flat)], 'flat.json'), labels);
  assert.deepEqual(readRealm(realm), { realm });
  assert.equal(realm.starts?.[0]?.scenario, flat.scenario);
  assert.equal(realm.starts?.[0]?.greeting, undefined);
});

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');

function pngWithCard(ccv3: string) {
  const v2 = { spec: 'chara_card_v2', spec_version: '2.0', data };
  const metadata = (key: string, value: string) => {
    const payload = Buffer.from(`tEXt${key}\0${value}`);
    const length = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    length.writeUInt32BE(payload.length - 4);
    checksum.writeUInt32BE(crc32(payload));
    return Buffer.concat([length, payload, checksum]);
  };
  return Buffer.concat([image.subarray(0, -12), metadata('chara', Buffer.from(JSON.stringify(v2)).toString('base64')),
    metadata('ccv3', ccv3), image.subarray(-12)]);
}

test('reads UTF-8 card and lore metadata from PNG, preferring ccv3 with a chara fallback', async () => {
  const v3 = { spec: 'chara_card_v3', spec_version: '3.0', data: { ...data, name: 'Серафима',
    character_book: { entries: [{ comment: 'Карта', content: 'Под сундуком.', keys: ['маршрут'] }] } } };
  const bytes = pngWithCard(Buffer.from(JSON.stringify(v3)).toString('base64'));
  const preferred = readSillyTavernPng(bytes, labels);
  const fallback = readSillyTavernPng(pngWithCard('not base64!'), labels);
  assert.equal(preferred?.title, 'Серафима');
  assert.deepEqual(preferred.lorebook?.[0]?.tags, ['маршрут']);
  assert.equal(fallback?.title, 'Лина');
  assert.deepEqual(fallback.lorebook?.[0]?.tags, ['Гавань', '/порт/i', 'доки, склад']);
  assert.equal(readSillyTavernPng(bytes.subarray(0, -1), labels), undefined);
  await assert.rejects(readRealmFile(new File([image], 'plain.png'), labels), { code: 'realm_file_png_card' });
});
