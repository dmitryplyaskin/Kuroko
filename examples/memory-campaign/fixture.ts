import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import type { ChatMessage } from '../../packages/contracts/src/chat';
import { isPersonaId, readPersona, type CreatePersona } from '../../packages/contracts/src/personas';
import { readRealm, type Realm } from '../../packages/contracts/src/realms';

export const campaignChatId = '83173e0c39a04e85a1a602ef2920cd34';
export const campaignTitle = 'Сухой берег — испытание памяти';
const files = new URL('./', import.meta.url);
const createApiRequire = createRequire(new URL('../../apps/api/package.json', import.meta.url));
const { getEncoding } = createApiRequire('js-tiktoken') as {
  getEncoding(name: 'o200k_base'): { encode(text: string, allowed: string[], disallowed: string[]): number[] };
};

export type Scene = { number: number; day: number; hour: string; title: string; messages: ChatMessage[] };

function readScenes(body: string, startNumber: number, firstMs: number): Scene[] {
  const sections = body.replaceAll('\r\n', '\n').split(/^## /m).slice(1);
  assert.equal(sections.length, 6, 'Each act must have six scenes');
  return sections.map((section, offset) => {
    const newline = section.indexOf('\n');
    const header = /^(\d{2}) \| ([1-4]) ((?:[01]\d|2[0-3]):[0-5]\d) \| (.+)$/.exec(section.slice(0, newline));
    assert(header, 'Malformed scene header');
    const [, numberText, dayText, hour, title] = header;
    assert(hour && title, 'Missing scene time or title');
    const number = Number(numberText);
    assert.equal(number, startNumber + offset, 'Scene numbers must be consecutive');
    const day = Number(dayText);
    const minuteOfDay = Number(hour.slice(0, 2)) * 60 + Number(hour.slice(3));
    const at = firstMs + (day - 1) * 86_400_000 + minuteOfDay * 60_000;
    const [, ...turns] = section.slice(newline).split(/^### (Игрок|Ведущий)\n/m);
    assert.equal(turns.length, 12, 'Each scene must have three exchanges');
    const messages: ChatMessage[] = [];
    for (let index = 0; index < 6; index++) {
      const role = index % 2 === 0 ? 'user' : 'assistant';
      assert.equal(turns[2 * index], role === 'user' ? 'Игрок' : 'Ведущий');
      const text = turns[2 * index + 1]?.trim();
      assert(text?.length && text.isWellFormed(), 'Empty or invalid dialogue');
      messages.push({ id: (number - 1) * 6 + index + 2, role, text, time: at + index * 1000 });
    }
    return { number, day, hour, title, messages };
  });
}

export function campaignTokenCount(messages: readonly ChatMessage[]) {
  const encoder = getEncoding('o200k_base');
  return messages.reduce((total, { text }) => total + encoder.encode(text, [], []).length, 0);
}

export async function loadCampaign() {
  const rawPersona = await Bun.file(new URL('persona.json', files)).json();
  const personaResult = readPersona(rawPersona);
  assert('draft' in personaResult && isPersonaId(rawPersona?.id), 'Invalid persona');
  const persona: CreatePersona = { id: rawPersona.id, ...personaResult.draft };
  const worldResult = readRealm(await Bun.file(new URL('world.json', files)).json());
  assert('realm' in worldResult, 'Invalid world');
  const world: Realm = worldResult.realm;
  const [start] = world.starts ?? [];
  assert(start?.greeting, 'The campaign needs a world opening');
  const firstMs = Date.parse('2026-11-24T00:00:00+03:00');
  const opening: ChatMessage = { id: 1, role: 'assistant', text: start.greeting, time: firstMs + 20_340_000,
    realmStart: { id: start.id, title: start.title } };
  const scenes = (await Promise.all(Array.from({ length: 6 }, async (_, index) => {
    const body = await Bun.file(new URL('act-' + (index + 1) + '.md', files)).text();
    return readScenes(body, index * 6 + 1, firstMs);
  }))).flat();
  const messages = [opening, ...scenes.flatMap((scene) => scene.messages)];
  const last = messages.at(-1)!;
  const altText = (await Bun.file(new URL('alternate.md', files)).text()).trim();
  assert(altText && altText !== last.text, 'The final reply needs a distinct alternate');
  const alternate: ChatMessage = { ...last, text: altText, time: last.time + 1000 };
  const unique = new Set(messages.map(({ text }) => text));
  assert.equal(unique.size, messages.length, 'Duplicate dialogue');
  for (const [index, message] of messages.entries()) {
    assert.equal(message.id, index + 1);
    assert.equal(message.role, index % 2 ? 'user' : 'assistant');
    if (index) assert(message.time > messages[index - 1]!.time, 'Time moved backwards');
  }
  const tokens = campaignTokenCount(messages);
  assert(tokens >= 38_000 && tokens <= 43_000, 'Campaign must fit the 40k-token fixture range');
  return { persona, world, scenes, messages, alternate, tokens };
}

export type Campaign = Awaited<ReturnType<typeof loadCampaign>>;
