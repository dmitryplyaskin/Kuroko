import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { Server, ServerResponse } from 'node:http';
import type { AgentDraft, SavedAgent } from '@kuroko/contracts/agents';
import { sceneSnapshotData, type ChatActivityTurn, type ChatListItem, type ChatMessage, type ChatNavigationResult, type ChatSceneState, type ChatSnapshot, type ChatStatus, type ChatToolCall, type ChatVariable, type SavedChat } from '@kuroko/contracts/chat';
import { defaultChatSettings } from '@kuroko/contracts/chatSettings';
import type { ChatMemory } from '@kuroko/contracts/chatMemory';
import { defaultConnectionSettings, type ConnectionState, type ProviderKey } from '@kuroko/contracts/connectionSettings';
import { instructionPresetTextLimit, type ActiveChatInstruction, type InstructionBase, type InstructionGroup,
  type InstructionBindingChange, type InstructionSettings } from '@kuroko/contracts/instructions';
import type { JsonObject, LlmCompletion, LlmRequest, LlmTool } from '@kuroko/contracts/llm';
import { personaPageSize, type CreatePersona, type PersonaBindingChange, type PersonaList, type SavedPersona } from '@kuroko/contracts/personas';
import type { Realm, RealmList, SavedRealm } from '@kuroko/contracts/realms';
import type { WorldSearchSettingsState } from '@kuroko/contracts/worldSearchSettings';
import { defaultTranslationSettings, translationInputTransform, type TranslationSettingsResponse } from '@kuroko/contracts/translation';
import { defaultSceneWorkerTriggers, sceneWorkerBeforeWaitSeconds, sceneWorkerInstructionLimit, type ChatWorkersStatus, type SceneWorkerUpdate, type WorkersState } from '@kuroko/contracts/workers';
import type { DelegateTaskResult, ToolsResponse } from '@kuroko/contracts/tools';
import { createSubagentBatch, runToolCall, toolDeclarations } from '@kuroko/tool-runtime';
import { createApp } from './app';
import { createAccountStore } from './auth/accountStore';
import { createPluginData } from './plugins/data';
import { openDatabase } from './storage/database';
import { loadCampaign } from '../../../examples/memory-campaign/fixture';

let db: ReturnType<typeof openDatabase>;
let accounts: ReturnType<typeof createAccountStore>;
let server: Server;
let baseUrl: string;
let vaultKey: Buffer;
let sceneWorker: AbortController | undefined;

beforeEach(async () => {
  vaultKey = randomBytes(32);
  db = openDatabase(':memory:', vaultKey);
  accounts = createAccountStore(db);
  await startTestServer();
});

async function startTestServer() {
  server = createApp({ db, vaultKey, secureCookie: true, sceneWorkerSignal: sceneWorker?.signal }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Test server failed to bind to a TCP port');
  }
  baseUrl = `http://127.0.0.1:${address.port}/api`;
}

async function restartWithSceneWorker() {
  sceneWorker?.abort();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sceneWorker = new AbortController();
  await startTestServer();
}

afterEach(async () => {
  sceneWorker?.abort();
  sceneWorker = undefined;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
});

type RequestOptions = { headers?: Record<string, string>; method?: string; body?: object; cookie?: string; account?: number; withHeader?: boolean; signal?: AbortSignal };

function request(path: string, { method = 'GET', body, cookie, account, withHeader = true, signal, headers: additionalHeaders }: RequestOptions = {}) {
  const headers = new Headers(additionalHeaders);
  if (method !== 'GET' && withHeader) headers.set('X-Kuroko-Request', '1');
  if (body) headers.set('Content-Type', 'application/json');
  if (cookie) headers.set('Cookie', cookie);
  if (account !== undefined) headers.set('X-Kuroko-Account', String(account));
  return fetch(`${baseUrl}${path}`, { method, headers, body: body && JSON.stringify(body), signal });
}

const password = 'example-long-passphrase';

function createTestSession(username: string) {
  if (!accounts.createUser(username, 'fixture-password-hash')) {
    throw new Error(`Expected to create test account ${username}`);
  }
  return issueTestSession(username);
}

function issueTestSession(username: string) {
  const account = accounts.findAccount(username.toLowerCase());
  if (!account) throw new Error(`Expected test account ${username}`);
  const token = accounts.issueSession(account, Date.now() + 60 * 60 * 1000);
  if (!token) throw new Error(`Expected a session for test account ${username}`);
  return `__Host-kuroko_session=${token}`;
}

function register(username: string) {
  return request('/auth/register', { method: 'POST', body: { username, password } });
}

function login(username: string, remember = false, cookie?: string) {
  return request('/auth/login', { method: 'POST', cookie, body: { username, password, remember } });
}

function sessionCookie(response: Response) {
  const cookie = response.headers.get('Set-Cookie');
  if (!cookie) throw new Error('Expected session cookie');
  return { header: cookie, token: cookie.split(';', 1)[0]! };
}

test('publishes instance plugin policy before login without caching', async () => {
  const response = await request('/plugin-policy');
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(await response.json()).toEqual({ mode: 'disabled', allowlist: [] });
});

test('saves active translation before it reaches the prompt and keeps visual translation out of history', async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sent: string[] = [];
  const translator = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
    const { q } = await request.json() as { q: string };
    sent.push(q);
    if (q === 'Открываю ворота') {
      started.resolve();
      await release.promise;
      return Response.json({ translatedText: 'I open the gate' });
    }
    if (q === 'The guard nods') return Response.json({ translatedText: 'Страж кивает' });
    if (q === 'He points north') return Response.json({ translatedText: 'Он указывает на север' });
    if (q === 'Зажигаю фонарь') return Response.json({ translatedText: 'I light the lantern' });
    return new Response(null, { status: 503 });
  } });
  const env = process.env.KUROKO_LIBRETRANSLATE_URL;
  try {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.env.KUROKO_LIBRETRANSLATE_URL = new URL('/translate', translator.url).href;
    await startTestServer();
    const cookie = createTestSession('translation-owner');
    const other = createTestSession('translation-other');
    const settings = defaultTranslationSettings();
    settings.incoming.provider = settings.outgoing.provider = 'libre';
    const savedSettings = await request('/plugins/translation/settings', { method: 'PUT', cookie, body: { revision: 0, settings } });
    expect(savedSettings.status).toBe(200);
    const { revision: settingsRevision } = await savedSettings.json() as TranslationSettingsResponse;
    const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
    const path = `/chats/${chat.id}`;
    const inputTransform = { id: translationInputTransform, messageId: 1 };
    const prompt = (revision: number) => request(`${path}/reply-prompt`, { method: 'POST', cookie, body: { revision } });
    const original = { id: 1, role: 'user', text: 'Открываю ворота', time: Date.now() } as const;
    const commit = request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages: [original], inputTransform } });
    await started.promise;
    expect((await prompt(chat.revision)).status).toBe(409);
    expect((await (await request(path, { cookie })).json() as SavedChat).messages).toEqual([]);
    release.resolve();
    const saved = await (await commit).json() as SavedChat;
    expect(saved.messages).toEqual([{ ...original, modelText: 'I open the gate', inputTransformId: translationInputTransform }]);
    expect((await (await prompt(saved.revision)).json() as ActiveChatInstruction).messages).toEqual([{ role: 'user', content: 'I open the gate' }]);
    expect(sent).toEqual(['Открываю ворота']);

    const markdown = '``use `code` here``\n\n````js\nconst fence = "```";\n````';
    const assistant = { id: 2, role: 'assistant', text: `The guard nods ${markdown}\n\nHe points north`, time: original.time + 1 } as const;
    const withReply = await (await request(path, { method: 'PUT', cookie, body: { revision: saved.revision, messages: [original, assistant] } })).json() as SavedChat;
    const visual = { chatId: chat.id, revision: settingsRevision, blocks: [assistant.text] };
    const oldKey = createHash('sha256').update(JSON.stringify([chat.id, settingsRevision, settings.incoming, undefined, visual.blocks])).digest('hex');
    createPluginData(db, vaultKey, translationInputTransform).cache.set(accounts.findAccount('translation-owner')!.id, chat.id, oldKey, ['Old translation'], 250);
    expect((await request('/plugins/translation/message', { method: 'POST', cookie: other, body: { ...visual, revision: 0 } })).status).toBe(404);
    for (const _ of [1, 2]) {
      expect(await (await request('/plugins/translation/message', { method: 'POST', cookie, body: visual })).json())
        .toEqual({ blocks: [`Страж кивает ${markdown}\n\nОн указывает на север`] });
    }
    expect(sent).toEqual(['Открываю ворота', 'The guard nods', 'He points north']);

    const failedEdit = await request(path, { method: 'PUT', cookie, body: { revision: withReply.revision,
      messages: [{ ...original, text: 'Другая реплика' }, assistant], inputTransform } });
    expect(failedEdit.status).toBe(502);
    expect((await (await request(path, { cookie })).json() as SavedChat).messages).toEqual([...saved.messages, assistant]);
    const continued = await (await request(path, { method: 'PUT', cookie, body: { revision: withReply.revision,
      messages: [original, assistant, { ...original, id: 3, text: 'Next turn' }] } })).json() as SavedChat;
    expect((await (await prompt(continued.revision)).json() as ActiveChatInstruction).messages).toEqual([
      { role: 'user', content: 'I open the gate' },
      { role: 'assistant', parts: [{ type: 'text', text: assistant.text }] },
      { role: 'user', content: 'Next turn' },
    ]);
    const draft = { ...original, id: 4, text: 'Зажигаю фонарь' };
    const preview = (revision: number, owner = cookie) => request(`${path}/prepare-input`, { method: 'POST', cookie: owner,
      body: { id: translationInputTransform, revision, text: draft.text } });
    expect((await preview(continued.revision, other)).status).toBe(404);
    expect((await preview(saved.revision)).status).toBe(409);
    const callsBeforePreview = sent.length;
    expect(await (await preview(continued.revision)).json()).toEqual({ text: 'I light the lantern' });
    expect(await (await request(path, { cookie })).json()).toEqual(continued);
    const reviewed = 'I light the blue lantern {{ as written }}';
    const sentDraft = await request(path, { method: 'PUT', cookie, body: { revision: continued.revision,
      messages: [...continued.messages, draft], inputTransform: { ...inputTransform, messageId: draft.id, preparedText: reviewed } } });
    expect(sentDraft.status).toBe(200);
    const afterReview = await sentDraft.json() as SavedChat;
    expect(afterReview.messages.at(-1)).toEqual({ ...draft, modelText: reviewed, inputTransformId: translationInputTransform });
    expect((await (await prompt(afterReview.revision)).json() as ActiveChatInstruction).messages?.at(-1)).toEqual({ role: 'user', content: reviewed });
    expect(sent.slice(callsBeforePreview)).toEqual([draft.text]);
  } finally {
    if (env === undefined) delete process.env.KUROKO_LIBRETRANSLATE_URL;
    else process.env.KUROKO_LIBRETRANSLATE_URL = env;
    release.resolve();
    await translator.stop(true);
  }
});

test('renders LLM translation prompts with the current chat template context', async () => {
  const cookie = createTestSession('translation-llm');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'translation-test-key');
  const settings = defaultTranslationSettings();
  for (const direction of ['incoming', 'outgoing'] as const) {
    const profile = settings[direction];
    profile.provider = 'llm';
    profile.presetId = presetId;
    profile.prompt = `Translate ${direction} for {{ chat.title }} into {{ translation.target_language }} ({{ translation.direction }}).`;
  }
  const path = '/plugins/translation/settings';
  const saveSettings = () => request(path, { method: 'PUT', cookie, body: { revision: 0, settings } });
  const incomingPrompt = settings.incoming.prompt;
  settings.incoming.prompt = '{{ translation.target_language';
  expect((await saveSettings()).status).toBe(422);
  settings.incoming.prompt = incomingPrompt;
  const saved = await saveSettings();
  expect(saved.status).toBe(200);
  const { revision } = await saved.json() as TranslationSettingsResponse;
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const sent: unknown[] = [];
  const mock = mockGeneration((_url, init) => {
    sent.push(JSON.parse(String(init?.body)).messages);
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Translated' }, finish_reason: 'stop' }] });
  });
  try {
    const prepare = await request(`/chats/${chat.id}/prepare-input`, { method: 'POST', cookie,
      body: { id: translationInputTransform, revision: chat.revision, text: 'Draft' } });
    expect(await prepare.json()).toEqual({ text: 'Translated' });
    const visualize = await request('/plugins/translation/message', { method: 'POST', cookie,
      body: { chatId: chat.id, revision, blocks: ['Reply'] } });
    expect(await visualize.json()).toEqual({ blocks: ['Translated'] });
    expect(sent).toEqual([
      [{ role: 'system', content: `Translate outgoing for ${chat.title} into en (outgoing).` }, { role: 'user', content: 'Draft' }],
      [{ role: 'system', content: `Translate incoming for ${chat.title} into ru (incoming).` }, { role: 'user', content: 'Reply' }],
    ]);
  } finally {
    mock.mockRestore();
  }
});

test('keeps personas private, validates variables, and protects retries and revisions', async () => {
  const cookie = createTestSession('persona-owner');
  const other = createTestSession('persona-other');
  const id = '1'.repeat(32);
  const path = `/personas/${id}`;
  const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABoIJXOAAAAABJRU5ErkJggg==';
  const draft: CreatePersona = {
    id, name: 'Ада', description: 'Штурман на борту', avatar,
    variables: [{ name: 'equipment', value: ['компас'] }, { name: 'rank', value: 3 }],
  };
  const create = (body: object) => request('/personas', { cookie, method: 'POST', body });
  const update = (body: object, owner = cookie) => request(path, { cookie: owner, method: 'PUT', body });
  const remove = (revision: number) => request(path, { cookie, method: 'DELETE', body: { revision } });
  const list = async (query = '', owner = cookie) => (await request(`/personas${query}`, { cookie: owner })).json() as Promise<PersonaList>;

  expect((await request('/personas')).status).toBe(401);
  const invalid = await create({ ...draft, variables: [...draft.variables, draft.variables[0]] });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ code: 'persona_invalid', field: '/variables/2/name' });
  const created = await create(draft);
  expect(created.status).toBe(201);
  const saved = await created.json() as SavedPersona;
  expect(saved).toMatchObject({ ...draft, revision: 0 });
  const replayed = await create(draft);
  expect(replayed.status).toBe(200);
  expect(await replayed.json()).toEqual(saved);

  expect(await list('', other)).toEqual({ items: [], total: 0, offset: 0 });
  expect((await request(path, { cookie: other })).status).toBe(404);
  expect((await request(`${path}/avatar`, { cookie: other })).status).toBe(404);
  expect((await update({ ...draft, revision: 0 }, other)).status).toBe(404);
  expect((await request(`${path}/favorite`, { method: 'PUT', body: { favorite: true }, cookie: other })).status).toBe(404);
  const image = await request(`${path}/avatar`, { cookie });
  expect(image.headers.get('Content-Type')).toBe('image/png');
  expect(image.headers.get('Cache-Control')).toBe('no-store');
  expect(Buffer.from(await image.arrayBuffer()).toString('base64')).toBe(avatar.split(',')[1]!);

  expect((await request(`${path}/favorite`, { method: 'PUT', body: { favorite: true }, cookie })).status).toBe(200);
  expect((await list('?q=ШТУРМАН&variables=with&favorites=1')).items).toEqual([
    { id, name: draft.name, excerpt: draft.description, revision: 0, hasAvatar: true, favorite: true, variableCount: 2 },
  ]);
  expect((await list('?variables=without')).total).toBe(0);
  const edited = { ...draft, name: 'Ада Рей', revision: 0, avatar: undefined };
  const changed = await update(edited);
  expect(changed.status).toBe(200);
  expect(await changed.json()).toMatchObject({ name: edited.name, revision: 1 });
  expect((await update(edited)).status).toBe(200);
  expect((await update({ ...draft, revision: 0 })).status).toBe(409);
  expect((await remove(0)).status).toBe(409);
  expect((await request(`${path}/avatar`, { cookie })).status).toBe(404);
  expect((await remove(1)).status).toBe(204);
  expect((await list()).total).toBe(0);
});

test('sorts and paginates personas and corrects an offset after the last page is removed', async () => {
  const cookie = createTestSession('persona-library');
  const ids = Array.from({ length: personaPageSize + 1 }, (_, index) => index.toString(16).padStart(32, '0'));
  for (const [index, id] of ids.entries()) {
    const response = await request('/personas', { cookie, method: 'POST', body: {
      id, name: `Персона ${String(index + 1).padStart(2, '0')}`, description: '', variables: [],
    } });
    expect(response.status).toBe(201);
  }
  const query = `/personas?sort=name-asc&offset=${personaPageSize}&variables=without`;
  const last = ids.at(-1);
  const page = await (await request(query, { cookie })).json() as PersonaList;
  expect(page).toMatchObject({ total: personaPageSize + 1, offset: personaPageSize, items: [{ id: last }] });
  expect((await request(`/personas/${last}`, { cookie, method: 'DELETE', body: { revision: 0 } })).status).toBe(204);
  const remaining = await (await request(query, { cookie })).json() as PersonaList;
  expect(remaining.offset).toBe(0);
  expect(remaining.items.map(({ id }) => id)).toEqual(ids.slice(0, -1));
});

test('persists an account’s selected persona and renders it only where prompts reference it', async () => {
  const cookie = createTestSession('active-persona-owner');
  const other = createTestSession('active-persona-other');
  const persona: CreatePersona = {
    id: '5'.repeat(32), name: 'Лина', description: 'Ранг {{ persona.vars.rank }}. {{ persona.vars.details.label }}.',
    avatar: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABoIJXOAAAAABJRU5ErkJggg==',
    variables: [
      { name: 'rank', value: 3 },
      { name: 'details', value: { label: '{{ persona.name }} в {{ vars.city }}', tags: ['картограф'] } },
      { name: 'loop', value: '{{ persona.vars.loop }}' },
    ],
  };
  const next: CreatePersona = { id: '6'.repeat(32), name: 'Рей', description: 'Страж.', variables: [] };
  const foreign: CreatePersona = { ...next, id: '7'.repeat(32), name: 'Другой игрок' };
  for (const [body, owner] of [[persona, cookie], [next, cookie], [foreign, other]] as const) {
    expect((await request('/personas', { method: 'POST', cookie: owner, body })).status).toBe(201);
  }
  const path = '/personas/active';
  const readSelection = async (owner = cookie) => (await request(path, { cookie: owner })).json();
  const select = (id: string | null) => request(path, { method: 'PUT', cookie, body: { id } });
  const identity = { id: persona.id, name: persona.name, revision: 0, hasAvatar: true };
  expect((await request(path)).status).toBe(401);
  expect(await readSelection()).toEqual({ id: null });
  expect(await (await select(persona.id)).json()).toEqual(identity);
  expect((await select(foreign.id)).status).toBe(404);
  const resumed = issueTestSession('active-persona-owner');
  expect(await readSelection(resumed)).toEqual(identity);
  expect(await readSelection(other)).toEqual({ id: null });

  const realm: Realm = {
    specVersion: '0.1.0', id: 'active-city', title: 'Город', base: 'Ночь.',
    variables: [{ name: 'city', value: 'Ривене' }],
    playerRoles: [{ id: 'runner', title: 'Беглец', description: 'Уходит от погони.', descriptionMode: 'append' }],
    starts: [{ id: 'escape', title: 'Побег', scenario: 'Рассвет.', playerRoleId: 'runner' }],
  };
  const world = await (await request('/realms', { method: 'POST', cookie, body: realm })).json() as SavedRealm;
  const prefix = '/settings/instructions';
  const preview = (text: string, owner = cookie) => request(`${prefix}/preview`, {
    method: 'POST', cookie: owner, body: { text, ...(owner === cookie ? { worldId: world.id } : {}) },
  });
  const plainWorld = 'Город\n\nНочь.\n\nРассвет.\n\nPlayer persona\nУходит от погони.';
  expect(await (await preview('{{ world().starts[0].context }}')).json()).toEqual({ text: plainWorld });
  expect(await (await preview('{{ persona.name }}. {{ persona.description }} {{ persona.vars.details.tags[0] }}.')).json())
    .toEqual({ text: 'Лина. Ранг 3. Лина в Ривене. картограф.' });
  expect(await (await preview('{{user}} / {{ persona.name }}')).json()).toEqual({ text: 'Лина / Лина' });
  expect(await (await preview('Имя [{{user}}]', other)).json()).toEqual({ text: 'Имя []' });
  expect(await (await preview('{{ "empty" if persona is none else persona.name }}', other)).json()).toEqual({ text: 'empty' });
  expect((await preview('{{ persona.vars.loop }}')).status).toBe(422);
  const text = '{{ world(world().id, world().starts[0].id, persona.id).context }}';
  const expected = 'Город\n\nНочь.\n\nРассвет.\n\nPlayer persona\nЛина\nРанг 3. Лина в Ривене.\n\nУходит от погони.';
  expect(await (await preview(text)).json()).toEqual({ text: expected });
  expect((await request(`${prefix}/presets`, {
    method: 'POST', cookie, body: { name: 'Побег', text, worldId: world.id },
  })).status).toBe(201);
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const promptPath = `${prefix}/active?chat=${chat.id}`;
  expect(await (await request(promptPath, { cookie })).json()).toMatchObject({ text: expected });
  const chatPath = `/chats/${chat.id}`;
  const messages: ChatMessage[] = [{
    id: 1, role: 'user', text: '{{user}} в {{ vars.city }}. {% raw %}{{user}}{% endraw %}', time: 1, renderedText: 'Подменённый текст',
  }];
  const save = (revision: number, messages: ChatMessage[]) => request(chatPath, { method: 'PUT', cookie, body: { revision, messages } });
  const savedResponse = await save(chat.revision, messages);
  expect(savedResponse.status).toBe(200);
  const saved = await savedResponse.json() as SavedChat;
  const renderedText = 'Лина в Ривене. {{user}}';
  expect(saved.messages).toEqual([{ ...messages[0]!, renderedText,
    author: { personaId: persona.id, name: persona.name, avatarId: expect.any(String) } }]);
  expect(saved.title).toBe(chat.title);
  expect(await (await request('/chats', { cookie })).json()).toMatchObject([{ id: chat.id, lastMessage: renderedText }]);
  expect(await (await request(promptPath, { cookie })).json()).toMatchObject({ messages: [{ role: 'user', content: renderedText }] });

  expect(await (await select(next.id)).json()).toEqual({ id: next.id, name: next.name, revision: 0, hasAvatar: false });
  expect(await (await preview('{{ persona.name }}')).json()).toEqual({ text: 'Рей' });
  expect(await (await save(chat.revision, messages)).json()).toEqual(saved);
  expect(await (await request(chatPath, { cookie })).json()).toEqual(saved);
  expect(await (await request(promptPath, { cookie })).json()).toMatchObject({ messages: [{ role: 'user', content: renderedText }] });
  const edited = { ...saved.messages[0]!, edited: true, text: 'Я — {{user}}.' };
  const editedResponse = await save(saved.revision, [edited]);
  expect(editedResponse.status).toBe(200);
  expect(await editedResponse.json()).toMatchObject({ messages: [{ ...edited, renderedText: 'Я — Рей.' }] });
  expect((await request(`/personas/${next.id}`, { method: 'DELETE', cookie, body: { revision: 0 } })).status).toBe(204);
  expect(await readSelection()).toEqual({ id: null });
  expect(await (await select(persona.id)).json()).toEqual(identity);
  expect(await (await select(null)).json()).toEqual({ id: null });
  expect(await (await preview('{{ "empty" if persona is none else persona.name }}')).json()).toEqual({ text: 'empty' });
});

test('keeps the original persona and avatar with each player message and its copies', async () => {
  const cookie = createTestSession('message-author-owner');
  const other = createTestSession('message-author-other');
  const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+rHxoAAAAASUVORK5CYII=';
  const first: CreatePersona = { id: '1'.repeat(32), name: 'Ада', description: '', avatar, variables: [] };
  const second: CreatePersona = { id: '2'.repeat(32), name: 'Борис', description: '', variables: [] };
  for (const body of [first, second]) expect((await request('/personas', { method: 'POST', cookie, body })).status).toBe(201);
  const { id, revision } = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${id}`;
  const open = async (path: string) => (await request(path, { cookie })).json() as Promise<SavedChat>;
  const select = (id: string) => request('/personas/active', { method: 'PUT', cookie, body: { id } });
  const save = async (revision: number, messages: ChatMessage[]) => {
    const response = await request(path, { method: 'PUT', cookie, body: { revision, messages } });
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };
  const message = (id: number, text: string): ChatMessage => ({ id, role: 'user', text, time: id });
  const anonymous = message(1, 'Я прихожу один.');
  const initial = await save(revision, [anonymous]);
  expect((await select(first.id)).status).toBe(200);
  const authored = await save(initial.revision, [anonymous, message(2, 'Я оглядываюсь.'), message(3, 'Я стучу.')]);
  const original = authored.messages[1]!.author!;
  const avatarPath = `/author-avatars/${original.avatarId}`;
  expect(original).toEqual({ personaId: first.id, name: first.name, avatarId: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(authored.messages[2]!.author).toEqual(original);
  expect(db.query('SELECT count(*) AS total FROM chat_author_avatars').get()).toEqual({ total: 1 });

  expect((await select(second.id)).status).toBe(200);
  const edited = { ...authored.messages[1]!, text: 'Я осматриваю дверь.', edited: true, author: { personaId: second.id, name: 'Подмена' } };
  const changed = await save(authored.revision, [anonymous, edited, authored.messages[2]!, { ...message(4, 'Я вхожу.'), author: original }]);
  expect(changed.messages.map(({ author }) => author)).toEqual([undefined, original, original, { personaId: second.id, name: second.name }]);
  expect(await (await request(path, { method: 'PUT', cookie, body: { revision: authored.revision, messages: changed.messages } })).json()).toEqual(changed);

  const firstPath = `/personas/${first.id}`;
  expect((await request(firstPath, { method: 'PUT', cookie, body: { revision: 0, name: 'Новое имя', description: '', variables: [] } })).status).toBe(200);
  expect((await request(firstPath, { method: 'DELETE', cookie, body: { revision: 1 } })).status).toBe(204);
  expect((await open(path)).messages).toEqual(changed.messages);
  const image = await request(path + avatarPath, { cookie });
  expect(image.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await image.arrayBuffer()).toString('base64')).toBe(avatar.split(',')[1]!);
  expect((await request(path + avatarPath, { cookie: other })).status).toBe(404);

  const copyPath = `/chats/${'3'.repeat(32)}`;
  expect((await request(`${path}/copy`, { method: 'POST', cookie, body: { id: '3'.repeat(32) } })).status).toBe(201);
  expect((await open(copyPath)).messages).toEqual(changed.messages);
  const pruned = await save(changed.revision, changed.messages.filter(({ id }) => id !== 2));
  expect((await request(path + avatarPath, { cookie })).status).toBe(200);
  await save(pruned.revision, pruned.messages.filter(({ id }) => id !== 3));
  expect((await request(path + avatarPath, { cookie })).status).toBe(404);
  expect((await request(copyPath + avatarPath, { cookie })).status).toBe(200);
  expect((await request(copyPath, { method: 'DELETE', cookie, body: { revision: 0 } })).status).toBe(204);
  expect(db.query('SELECT * FROM chat_author_avatars').all()).toEqual([]);
});

test('applies persona pins at the matching chat entry and allows manual changes', async () => {
  const cookie = createTestSession('pins-owner');
  const other = createTestSession('pins-other');
  const defaultId = 'a'.repeat(32);
  const worldPersonaId = 'b'.repeat(32);
  const chatPersonaId = 'c'.repeat(32);
  for (const [id, name] of [[defaultId, 'Лина'], [worldPersonaId, 'Рей'], [chatPersonaId, 'Мира']]) {
    const response = await request('/personas', { method: 'POST', cookie, body: { id, name, description: '', variables: [] } });
    expect(response.status).toBe(201);
  }
  const createWorld = async (id: string, avatar?: string) => {
    const response = await request('/realms', { method: 'POST', cookie, body: {
      specVersion: '0.1.0', id, title: id, base: 'Город.', avatar,
      starts: [{ id: 'start', title: 'Старт', greeting: 'Привет, {{ user }}!', scenario: 'Утро.' }],
    } });
    expect(response.status).toBe(201);
    return (await response.json() as SavedRealm).id;
  };
  const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABoIJXOAAAAABJRU5ErkJggg==';
  const realmId = await createWorld('pinned-world', avatar);
  const pinnedWorld = { id: realmId, title: 'pinned-world', hasAvatar: true };
  const otherRealmId = await createWorld('other-world');
  const createChat = (world?: string, id?: string) => request('/chats', { method: 'POST', cookie, body: world ? { realmId: world, id } : undefined });
  const plain = await (await createChat()).json() as ChatNavigationResult;
  const context = `/personas/bindings?realmId=${realmId}&chatId=${plain.id}`;
  const pin = (scope: PersonaBindingChange['scope'], id: string, pinned = true, owner = cookie) =>
    request(context, { method: 'PUT', cookie: owner, body: { scope, id, pinned } satisfies PersonaBindingChange });
  const select = (id: string | null) => request('/personas/active', { method: 'PUT', cookie, body: { id } });
  const selection = async () => (await request('/personas/active', { cookie })).json();
  const enter = (id: string, owner = cookie) => request(`/chats/${id}/open`, { method: 'POST', cookie: owner });
  const bindingsPath = (id: string) => `/personas/${id}/bindings`;
  const changeBinding = (id: string, scope: 'chat' | 'world', targetId: string, pinned: boolean) =>
    request(bindingsPath(id), { method: 'PUT', cookie, body: { scope, targetId, pinned } });

  expect(plain.personaSelection).toEqual({ id: null });
  expect(await (await pin('default', worldPersonaId)).json()).toEqual({ default: worldPersonaId, world: null, chat: null });
  expect(await (await pin('default', defaultId)).json()).toEqual({ default: defaultId, world: null, chat: null });
  expect(await (await pin('default', worldPersonaId, false)).json()).toMatchObject({ default: defaultId });
  expect((await pin('world', worldPersonaId)).status).toBe(200);
  expect(await (await pin('chat', chatPersonaId)).json()).toEqual({ default: defaultId, world: worldPersonaId, chat: chatPersonaId });
  expect(await selection()).toEqual({ id: null });
  expect(await (await request(context, { cookie: other })).json()).toEqual({ default: null, world: null, chat: null });
  expect((await pin('chat', chatPersonaId, true, other)).status).toBe(404);
  expect((await enter(plain.id, other)).status).toBe(404);
  expect((await request(bindingsPath(worldPersonaId), { cookie: other })).status).toBe(404);
  expect(await (await changeBinding(worldPersonaId, 'world', otherRealmId, true)).json()).toMatchObject({
    worlds: [{ id: otherRealmId }, { id: realmId }],
  });
  expect(await (await changeBinding(worldPersonaId, 'world', otherRealmId, false)).json()).toEqual({
    current: { default: defaultId, world: null, chat: null }, worlds: [pinnedWorld], chats: [],
  });
  expect((await request(`/chats/${plain.id}/title`, { method: 'PUT', cookie, body: { title: 'Начало пути' } })).status).toBe(200);
  expect(await (await request(bindingsPath(chatPersonaId), { cookie })).json()).toEqual({
    current: { default: defaultId, world: null, chat: null }, worlds: [],
    chats: [{ id: plain.id, title: 'Начало пути', createdAt: plain.createdAt }],
  });

  const withDefault = await (await createChat(otherRealmId)).json() as ChatNavigationResult;
  expect(withDefault).toMatchObject({ personaSelection: { id: defaultId }, messages: [{ text: 'Привет, Лина!' }] });
  const replayId = 'e'.repeat(32);
  const withWorld = await (await createChat(realmId, replayId)).json() as ChatNavigationResult;
  expect(withWorld).toMatchObject({ personaSelection: { id: worldPersonaId }, messages: [{ text: 'Привет, Рей!' }] });
  expect(await selection()).toMatchObject({ id: worldPersonaId });
  expect(await (await createChat()).json()).toMatchObject({ personaSelection: { id: defaultId } });

  expect((await select(null)).status).toBe(200);
  expect(await (await createChat(realmId, replayId)).json()).toMatchObject({ id: withWorld.id, personaSelection: { id: null } });
  expect((await request(`/chats/${plain.id}`, { cookie })).status).toBe(200);
  expect(await selection()).toEqual({ id: null });
  expect(await (await enter(plain.id)).json()).toMatchObject({ personaSelection: { id: chatPersonaId } });
  expect((await select(defaultId)).status).toBe(200);
  expect(await (await enter(withWorld.id)).json()).toMatchObject({ personaSelection: { id: defaultId } });
  expect(await (await changeBinding(worldPersonaId, 'chat', withWorld.id, true)).json()).toMatchObject({
    chats: [{ id: withWorld.id, realm: pinnedWorld }],
  });
  expect(await (await enter(plain.id)).json()).toMatchObject({ personaSelection: { id: chatPersonaId } });
  expect(await (await changeBinding(chatPersonaId, 'chat', plain.id, false)).json()).toMatchObject({ chats: [] });
  expect(await selection()).toMatchObject({ id: chatPersonaId });
  expect((await select(defaultId)).status).toBe(200);
  expect(await (await enter(plain.id)).json()).toMatchObject({ personaSelection: { id: defaultId } });
  expect((await request(`/chats/${plain.id}`, { method: 'DELETE', cookie, body: { revision: plain.revision } })).status).toBe(204);
  expect(await (await changeBinding(chatPersonaId, 'chat', plain.id, false)).json()).toMatchObject({ chats: [] });
  expect((await request(`/personas/${worldPersonaId}`, { method: 'DELETE', cookie, body: { revision: 0 } })).status).toBe(204);
  expect(await (await request(context, { cookie })).json()).toEqual({ default: defaultId, world: null, chat: null });
  expect(await (await createChat(realmId)).json()).toMatchObject({ personaSelection: { id: defaultId } });
});

test('uses world instructions for existing chats and restores a portable preset without activating it', async () => {
  const cookie = createTestSession('world-instructions-owner');
  const recipient = createTestSession('world-instructions-recipient');
  const path = '/settings/instructions';
  async function addPreset(owner: string, name: string, text: string) {
    const response = await request(`${path}/presets`, { method: 'POST', cookie: owner, body: { name, text } });
    expect(response.status).toBe(201);
    const settings = await response.json() as InstructionSettings;
    return settings.presets.find(({ id }) => id === settings.activePresetId)!;
  }
  const pinned = await addPreset(cookie, 'Guide', 'Preset for {{ world().title }}.');
  const account = await addPreset(cookie, 'General', 'Account instruction.');
  const world: Realm = {
    specVersion: '0.1.0', id: 'instruction-world', title: 'Harbor', base: 'An old harbor.',
    instructions: {
      mode: 'append', text: 'Start: {{ world().starts[0].title }}.',
      preset: { id: pinned.id, name: pinned.name, text: pinned.text },
    },
    starts: [{ id: 'arrival', title: 'Arrival', scenario: 'At the docks.' }],
  };
  const invalid = await request('/realms', { method: 'POST', cookie, body: {
    ...world, instructions: { ...world.instructions, text: '{{ ' },
  } });
  expect(invalid.status).toBe(422);
  expect(await invalid.json()).toMatchObject({ code: 'prompt_template_invalid', field: '/instructions/text' });

  const created = await request('/realms', { method: 'POST', cookie, body: world });
  expect(created.status).toBe(201);
  const saved = await created.json() as SavedRealm;
  async function start(owner: string, realmId?: string) {
    const response = await request('/chats', { method: 'POST', cookie: owner, body: realmId ? { realmId } : undefined });
    expect(response.status).toBe(201);
    return (await response.json() as SavedChat).id;
  }
  const chat = await start(cookie, saved.id);
  const readPrompt = async (owner: string, id: string) => (await request(`${path}/active?chat=${id}`, { cookie: owner })).json();
  expect(await readPrompt(cookie, chat)).toMatchObject({ text: 'Account instruction.\n\nPreset for Harbor.\n\nStart: Arrival.' });
  expect(await readPrompt(cookie, await start(cookie))).toMatchObject({ text: account.text });

  const replacing: Realm = { ...world, instructions: { ...world.instructions!, mode: 'replace' } };
  expect((await request(`/realms/${saved.id}`, { method: 'PUT', cookie, body: { revision: saved.revision, realm: replacing } })).status).toBe(200);
  expect(await readPrompt(cookie, chat)).toMatchObject({ text: 'Preset for Harbor.\n\nStart: Arrival.' });
  const updatedText = 'Updated guide for {{ world().title }}.';
  expect((await request(`${path}/presets/${pinned.id}`, {
    method: 'PUT', cookie, body: { revision: pinned.revision, text: updatedText },
  })).status).toBe(200);
  expect(await readPrompt(cookie, chat)).toMatchObject({ text: 'Updated guide for Harbor.\n\nStart: Arrival.' });

  const existing = await addPreset(recipient, 'Guide', 'Recipient instruction.');
  const file: Realm = { ...replacing, instructions: {
    ...replacing.instructions!, preset: { name: pinned.name, text: updatedText },
  } };
  const load = (realm: Realm) => request('/realms', { method: 'POST', cookie: recipient, body: realm });
  const imported = await load(file);
  expect(imported.status).toBe(201);
  const copy = await imported.json() as SavedRealm;
  expect((await load(file)).status).toBe(200);
  const settings = await (await request(path, { cookie: recipient })).json() as InstructionSettings;
  expect(settings.activePresetId).toBe(existing.id);
  expect(settings.presets).toMatchObject([{ id: existing.id, text: existing.text }, {
    id: copy.realm.instructions?.preset?.id, name: 'Guide (2)', text: updatedText,
  }]);
  expect(await readPrompt(recipient, await start(recipient, copy.id))).toMatchObject({
    text: 'Updated guide for Harbor.\n\nStart: Arrival.',
  });
  expect((await request(`${path}/presets/${pinned.id}`, { method: 'DELETE', cookie, body: { revision: pinned.revision + 1 } })).status).toBe(200);
  expect(await readPrompt(cookie, chat)).toMatchObject({ text: 'Preset for Harbor.\n\nStart: Arrival.' });
});

test('pins instructions by default, world and chat without changing other conversations', async () => {
  const cookie = createTestSession('instruction-bindings-owner');
  const foreign = createTestSession('instruction-bindings-foreign');
  const root = '/settings/instructions';
  const create = async (name: string, owner = cookie) => {
    const response = await request(`${root}/presets`, { method: 'POST', cookie: owner, body: { name, text: name, apply: false } });
    expect(response.status).toBe(201);
    const { presets } = await response.json() as InstructionSettings;
    return presets.find((preset) => preset.name === name)!;
  };
  const account = await create('Default style');
  const world = await create('World style');
  const privateChat = await create('Chat style');
  const foreignPreset = await create('Foreign style', foreign);
  const savedWorld = await (await request('/realms', { method: 'POST', cookie, body: {
    specVersion: '0.1.0', id: 'instruction-bindings-world', title: 'Harbor', base: 'Old streets.',
    instructions: { mode: 'replace', text: 'World rules.' },
  } })).json() as SavedRealm;
  const createChat = async (realmId?: string) => (await (await request('/chats', { method: 'POST', cookie, body: { realmId } })).json() as SavedChat).id;
  const chat = await createChat(savedWorld.id);
  const neighbor = await createChat(savedWorld.id);
  const standalone = await createChat();
  const bindings = `${root}/bindings?realmId=${savedWorld.id}&chatId=${chat}`;
  const change = (scope: InstructionBindingChange['scope'], presetId: string | null, expectedPresetId: string | null, owner = cookie) =>
    request(bindings, { method: 'PUT', cookie: owner, body: { scope, presetId, expectedPresetId } satisfies InstructionBindingChange });
  const prompt = async (id: string) => (await (await request(`${root}/active?chat=${id}`, { cookie })).json() as ActiveChatInstruction).text;

  expect(await (await change('default', account.id, null)).json()).toEqual({ default: account.id, world: null, chat: null });
  expect(await prompt(standalone)).toBe(account.text);
  expect((await change('world', foreignPreset.id, null)).status).toBe(404);
  expect((await change('world', foreignPreset.id, null, foreign)).status).toBe(404);
  expect((await change('chat', foreignPreset.id, null, foreign)).status).toBe(404);
  expect(await (await change('world', world.id, null)).json()).toEqual({ default: account.id, world: world.id, chat: null });
  expect(await prompt(neighbor)).toBe('World style\n\nWorld rules.');
  expect(await (await change('chat', privateChat.id, null)).json()).toEqual({ default: account.id, world: world.id, chat: privateChat.id });
  expect((await change('chat', privateChat.id, null)).status).toBe(200);
  expect((await change('chat', null, null)).status).toBe(409);
  expect(await prompt(chat)).toBe('Chat style\n\nWorld rules.');
  expect(await prompt(neighbor)).toBe('World style\n\nWorld rules.');
  const status = await (await request(`/chats/${chat}/status`, { cookie })).json() as ChatStatus;
  expect(status.instructions).toEqual({
    chatPresetId: privateChat.id,
    active: [{ scope: 'chat', name: privateChat.name }],
    choices: [privateChat, account, world].map(({ id, name }) => ({ id, name })),
  });
  const copy = '7b'.repeat(16);
  expect((await request(`/chats/${chat}/copy`, { method: 'POST', cookie, body: { id: copy } })).status).toBe(201);
  expect(await prompt(copy)).toBe('Chat style\n\nWorld rules.');
  expect((await change('chat', null, privateChat.id)).status).toBe(200);
  expect(await prompt(chat)).toBe('World style\n\nWorld rules.');
  expect((await request(`${root}/presets/${privateChat.id}`, { method: 'DELETE', cookie, body: { revision: privateChat.revision } })).status).toBe(200);
  expect(await prompt(copy)).toBe('World style\n\nWorld rules.');
  expect((await change('world', null, world.id)).status).toBe(200);
  expect(await prompt(chat)).toBe('World rules.');
  expect((await change('default', null, account.id)).status).toBe(200);
  expect(await prompt(standalone)).toBeNull();
});

test('applies a start’s role to its player persona in realm context and chat instructions', async () => {
  const cookie = createTestSession('player-role-owner');
  const other = createTestSession('player-role-other');
  const persona = { id: '3'.repeat(32), name: 'Лина', description: 'Собирает карты.', variables: [] };
  const foreignPersona = { ...persona, id: '4'.repeat(32) };
  expect((await request('/personas', { method: 'POST', cookie, body: persona })).status).toBe(201);
  expect((await request('/personas', { method: 'POST', cookie: other, body: foreignPersona })).status).toBe(201);
  const realm: Realm = {
    specVersion: '0.1.0', id: 'fortress', title: 'Крепость', base: 'Ворота закрыты.',
    playerRoles: [
      { id: 'runner', title: 'Беглец', description: 'Уходит от погони.', descriptionMode: 'append' },
      { id: 'guard', title: 'Страж', name: 'Рей', description: 'Охраняет ворота.', descriptionMode: 'replace' },
    ],
    starts: [
      { id: 'escape', title: 'Побег', scenario: 'Ночь.', playerRoleId: 'runner' },
      { id: 'watch', title: 'Дозор', scenario: 'Рассвет.', playerRoleId: 'guard' },
      { id: 'return', title: 'Возвращение', scenario: 'Полдень.', playerRoleId: 'runner' },
      { id: 'own', title: 'Визит', scenario: 'Вечер.' },
    ],
  };
  const create = (body: Realm) => request('/realms', { method: 'POST', cookie, body });
  const invalid = await create({ ...realm, playerRoles: [] });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ code: 'realm_reference_missing', field: '/starts/0/playerRoleId' });
  const duplicate = await create({ ...realm, playerRoles: [...realm.playerRoles!, realm.playerRoles![0]!] });
  expect(duplicate.status).toBe(400);
  expect(await duplicate.json()).toEqual({ code: 'realm_duplicate_id', field: '/playerRoles/2/id' });
  const created = await create(realm);
  expect(created.status).toBe(201);
  const saved = await created.json() as SavedRealm;
  expect(saved.realm).toEqual(realm);

  const contextPath = `/realms/${saved.id}/context`;
  const context = (start: string, id = persona.id) => request(`${contextPath}?start=${start}&persona=${id}`, { cookie });
  const appended = { name: 'Лина', description: 'Собирает карты.\n\nУходит от погони.' };
  for (const start of ['escape', 'return']) {
    expect(await (await context(start)).json()).toMatchObject({ playerRole: realm.playerRoles![0], playerPersona: appended });
  }
  expect(await (await context('watch')).json()).toMatchObject({
    playerRole: realm.playerRoles![1], playerPersona: { name: 'Рей', description: 'Охраняет ворота.' },
  });
  expect(await (await context('own')).json()).toEqual({
    base: realm.base, scenario: 'Вечер.', entries: [], playerPersona: { name: persona.name, description: persona.description },
  });
  expect(await (await request(`${contextPath}?start=escape`, { cookie })).json())
    .toMatchObject({ playerPersona: { description: 'Уходит от погони.' } });
  const denied = await context('escape', foreignPersona.id);
  expect(denied.status).toBe(404);
  expect(await denied.json()).toEqual({ code: 'persona_not_found' });

  const instructions = '/settings/instructions';
  const text = `{{ world(world().id, world().starts[0].id, "${persona.id}").context }}`;
  const preview = (text: string) => request(`${instructions}/preview`, {
    method: 'POST', cookie, body: { text, worldId: saved.id },
  });
  expect(await (await preview('{{ world().starts[1].player_persona.name }}')).json()).toEqual({ text: 'Рей' });
  expect((await preview(text.replace(persona.id, foreignPersona.id))).status).toBe(422);
  const withRole = 'Крепость\n\nВорота закрыты.\n\nНочь.\n\nPlayer persona\nЛина\nСобирает карты.\n\nУходит от погони.';
  expect(await (await preview(text)).json()).toEqual({ text: withRole });
  expect((await request(`${instructions}/presets`, {
    method: 'POST', cookie, body: { name: 'Побег', text, worldId: saved.id },
  })).status).toBe(201);
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  expect(await (await request(`${instructions}/active?chat=${chat.id}`, { cookie })).json()).toMatchObject({ text: withRole });
});

test('validates, searches, sorts and edits private realms without overwriting newer revisions', async () => {
  const cookie = createTestSession('realm-owner');
  const other = createTestSession('realm-other');
  const path = '/realms';
  const realm: Realm = {
    specVersion: '0.1.0', id: 'последний поезд / night', title: 'Последний поезд', base: 'Ночная станция',
    characters: [{ id: 'lina', title: 'Лина', content: 'Пассажирка' }],
    variables: [{ name: 'weather', value: { fog: true, winds: ['north', 'west'] } }],
    lorebook: [{ id: 'delay', title: 'Задержка', content: 'Сигнал пропал на 100%' }],
    sections: [{ id: 'locations', title: 'Локации', entries: [{ id: 'pier', title: 'Причал', content: 'Старая пристань' }] }],
    starts: [{ id: 'platform', title: 'На платформе', greeting: 'Вы ждёте поезд?', characterIds: ['lina'],
      loreEntryIds: ['delay'], sectionEntries: [{ sectionId: 'locations', entryId: 'pier' }] }],
  };
  const create = (body: object, owner = cookie) => request(path, { method: 'POST', cookie: owner, body });
  const list = async (query: Record<string, string> = {}, owner = cookie) => {
    const result = await request(`${path}?${new URLSearchParams(query)}`, { cookie: owner });
    expect(result.status).toBe(200);
    return await result.json() as RealmList;
  };

  expect((await request(path)).status).toBe(401);
  expect(await (await create({ ...realm, sections: [] })).json()).toEqual({ code: 'realm_reference_missing', field: '/starts/0/sectionEntries/0' });
  expect(await (await create({ ...realm, characters: [...realm.characters!, ...realm.characters!] })).json()).toEqual({
    code: 'realm_duplicate_id', field: '/characters/1/id',
  });
  expect(await (await create({ ...realm, starts: [{ id: 'empty', title: 'Пустой старт' }] })).json()).toEqual({ code: 'realm_invalid', field: '/starts/0' });
  const created = await create(realm);
  expect(created.status).toBe(201);
  const saved = await created.json() as SavedRealm;
  const itemPath = `${path}/${saved.id}`;
  expect(created.headers.get('location')).toBe(`/api${itemPath}`);
  expect(saved.realm).toEqual(realm);
  expect(await (await create(realm)).json()).toEqual(saved);
  const reordered = await create({ ...realm, variables: [{ value: { winds: ['north', 'west'], fog: true }, name: 'weather' }] });
  expect(reordered.status).toBe(200);
  expect(await reordered.json()).toEqual(saved);
  expect((await create({ ...realm, variables: [{ name: 'weather', value: { fog: true, winds: ['west', 'north'] } }] })).status).toBe(409);
  expect((await create({ ...realm, title: 'Повтор' })).status).toBe(409);
  expect((await create({ specVersion: '0.1.0', id: 'archive', title: 'архив', base: 'Подземелье' })).status).toBe(201);

  const page = await list({ sort: 'title-asc', limit: '1', offset: '1' });
  expect(page.total).toBe(2);
  expect(page.items).toEqual([{ id: saved.id, title: realm.title, excerpt: realm.base, starts: 1, characters: 1,
    createdAt: saved.createdAt, updatedAt: saved.updatedAt }]);
  expect((await list({ sort: 'title-desc' })).items.map(({ title }) => title)).toEqual([realm.title, 'архив']);
  expect((await list({ q: 'СТАРАЯ ПРИСТАНЬ' })).items.map(({ id }) => id)).toEqual([saved.id]);
  expect((await list({ q: '100%' })).total).toBe(1);
  expect((await list({ q: '101%' })).total).toBe(0);
  expect((await request(`${path}?sort=unknown`, { cookie })).status).toBe(400);
  expect((await request(`${path}?limit=0`, { cookie })).status).toBe(400);
  expect(await list({}, other)).toEqual({ items: [], total: 0 });
  expect((await request(itemPath, { cookie: other })).status).toBe(404);
  expect((await request(itemPath, { method: 'DELETE', cookie: other })).status).toBe(404);

  const put = (body: { revision: number; realm: Realm }, owner = cookie) => request(itemPath, { method: 'PUT', cookie: owner, body });
  const update = { revision: saved.revision, realm: { ...realm, title: 'Ночная станция', lorebook: [], starts: [] } };
  expect((await put(update, other)).status).toBe(404);
  expect((await put({ ...update, realm: { ...update.realm, id: 'new-id' } })).status).toBe(400);
  const updated = await (await put(update)).json() as SavedRealm;
  expect(updated.revision).toBe(saved.revision + 1);
  expect(await (await put(update)).json()).toEqual(updated);
  expect((await put({ ...update, realm })).status).toBe(409);
  expect(await (await request(itemPath, { cookie })).json()).toEqual(updated);
  expect((await list({ q: '100%' })).total).toBe(0);
  expect((await request(`${itemPath}?revision=${saved.revision}`, { method: 'DELETE', cookie })).status).toBe(409);
  expect((await request(`${itemPath}?revision=${updated.revision}`, { method: 'DELETE', cookie })).status).toBe(204);
  expect((await request(itemPath, { cookie })).status).toBe(404);
  expect((await list()).total).toBe(1);
});

test('stores realm metadata and avatars and serves the library image only to its owner', async () => {
  const cookie = createTestSession('avatar-owner');
  const other = createTestSession('avatar-other');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nmXsAAAAASUVORK5CYII=';
  const avatar = `data:image/png;base64,${png}`;
  const realm: Realm = {
    specVersion: '0.1.0', id: 'islands', title: 'Острова', base: 'Штормы и маяки',
    description: 'История островов', author: 'Мира', version: '2.0', authorNotes: 'Черновик путеводителя', tags: ['Навигация'], avatar,
    characters: [{ id: 'keeper', title: 'Аркадий', content: 'Работает по ночам', summary: 'Смотритель сигнальной башни', avatar }],
  };
  const create = (body: Realm) => request('/realms', { method: 'POST', cookie, body });
  const invalid = await create({ ...realm, avatar: `data:image/jpeg;base64,${png}` });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toEqual({ code: 'realm_invalid', field: '/avatar' });
  const created = await create(realm);
  expect(created.status).toBe(201);
  const saved = await created.json() as SavedRealm;
  const path = `/realms/${saved.id}`;
  expect(await (await request(path, { cookie })).json()).toEqual(saved);
  for (const q of ['НАВИГАЦИЯ', 'Сигнальной башни', 'Мира']) {
    const list = await request(`/realms?${new URLSearchParams({ q })}`, { cookie });
    expect(await list.json()).toEqual({ items: [{
      id: saved.id, title: realm.title, excerpt: realm.description, createdAt: saved.createdAt, updatedAt: saved.updatedAt,
      characters: 1, starts: 0, hasAvatar: true, tags: ['Навигация'],
    }], total: 1 });
  }
  const image = await request(`${path}/avatar`, { cookie });
  expect(image.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.from(png, 'base64'));
  expect((await request(`${path}/avatar`, { cookie: other })).status).toBe(404);
  const removed = await request(path, { method: 'PUT', cookie, body: { revision: saved.revision, realm: { ...realm, avatar: undefined } } });
  expect(removed.status).toBe(200);
  expect((await request(`${path}/avatar`, { cookie })).status).toBe(404);
});

test('combines realm filters and keeps favorites separate from the card revision', async () => {
  const cookie = createTestSession('filters-owner');
  const other = createTestSession('filters-other');
  const create = async (card: Partial<Realm> & Pick<Realm, 'id' | 'title'>, owner = cookie) => {
    const response = await request('/realms', { method: 'POST', cookie: owner, body: { specVersion: '0.1.0', base: 'Море', ...card } });
    expect(response.status).toBe(201);
    return await response.json() as SavedRealm;
  };
  const island = await create({ id: 'island', title: 'Маяк', author: ' Лина ', tags: ['Море', 'Туман'], starts: [
    { id: 'storm', title: 'Шторм', greeting: 'Волны бьют о берег' },
  ] });
  await create({ id: 'crossing', title: 'Архипелаг', author: 'лина', tags: ['море'] });
  await create({ id: 'port', title: 'Порт', author: 'Даня', tags: ['МОРЕ', 'туман'] });
  await create({ id: 'private', title: 'Чужой мир', author: 'Другой', tags: ['Чужой тег'] }, other);

  const list = async (query: string) => await (await request(`/realms?${query}`, { cookie })).json() as RealmList;
  const titles = async (query: string) => (await list(query)).items.map(({ title }) => title);
  const query = (pairs: [string, string][]) => new URLSearchParams(pairs).toString();
  expect(await titles(query([['sort', 'title-asc'], ['tag', 'мОре']]))).toEqual(['Архипелаг', 'Маяк', 'Порт']);
  expect(await titles(query([['tag', 'МОРЕ'], ['tag', 'ТУМАН'], ['starts', 'without']]))).toEqual(['Порт']);
  expect(await titles(query([['author', 'ЛИНА'], ['tag', ' море '], ['starts', 'with'], ['q', 'шторм']]))).toEqual(['Маяк']);
  expect((await list(query([['tag', 'Туман'], ['limit', '1'], ['offset', '1']]))).total).toBe(2);
  expect((await request('/realms?starts=invalid', { cookie })).status).toBe(400);
  const filters = await (await request('/realms/filters', { cookie })).json() as { tags: { value: string }[]; authors: { value: string }[] };
  expect(filters.tags.map(({ value }) => value)).toEqual(['море', 'туман']);
  expect(filters.authors.map(({ value }) => value)).toEqual(['даня', 'лина']);

  const favorite = (value: unknown, owner = cookie) => request(`/realms/${island.id}/favorite`, {
    method: 'PUT', cookie: owner, body: { favorite: value },
  });
  expect((await favorite(true, other)).status).toBe(404);
  expect((await favorite('true')).status).toBe(400);
  expect(await titles('favorites=1')).toEqual([]);
  expect(await (await favorite(true)).json()).toEqual({ id: island.id, favorite: true });
  expect(await titles('favorites=1&starts=with')).toEqual(['Маяк']);
  expect((await list('favorites=1')).items[0]?.favorite).toBe(true);
  const saved = await (await request(`/realms/${island.id}`, { cookie })).json();
  expect(saved).toEqual({ ...island, favorite: true });
  const edited = await request(`/realms/${island.id}`, { method: 'PUT', cookie, body: {
    revision: island.revision, realm: { ...island.realm, tags: ['Ветер'] },
  } });
  expect(edited.status).toBe(200);
  expect(await edited.json()).toMatchObject({ favorite: true, revision: 1 });
  expect((await list('favorites=1')).items[0]?.tags).toEqual(['Ветер']);
  expect(await titles(query([['favorites', '1'], ['tag', 'ветер']]))).toEqual(['Маяк']);
  expect(await titles(query([['favorites', '1'], ['tag', 'море']]))).toEqual([]);
  expect(await (await favorite(false)).json()).toEqual({ id: island.id, favorite: false });
  expect(await titles('favorites=1')).toEqual([]);
});

test('resolves only the selected context entries in global order across realm sections', async () => {
  const cookie = createTestSession('context-owner');
  const realm: Realm = {
    specVersion: '0.1.0', id: 'context-card', title: 'Маяк', base: 'Остров',
    characters: [{ id: 'keeper', title: 'Смотритель', content: 'Смотрит на море' },
      { id: 'guest', title: 'Гость', content: 'Только что прибыл', order: 3 }],
    lorebook: [{ id: 'secret', title: 'Секрет', content: 'Закрытая комната', order: 1 },
      { id: 'bells', title: 'Звонки', content: 'Дважды в полночь', order: 3 }],
    sections: [{ id: 'locations', title: 'Локации', entries: [{ id: 'shore', title: 'Берег', content: 'Песок', order: 2 }] }],
    starts: [{ id: 'arrive', title: 'Приезд', scenario: 'Ночь', characterIds: ['guest', 'keeper'], loreEntryIds: ['bells'],
      sectionEntries: [{ sectionId: 'locations', entryId: 'shore' }] }],
  };
  const created = await request('/realms', { method: 'POST', cookie, body: realm });
  expect(created.status).toBe(201);
  const saved = await created.json() as SavedRealm;
  const path = `/realms/${saved.id}`;
  expect(await (await request(`${path}/context`, { cookie })).json()).toEqual({ base: realm.base, entries: [] });
  expect((await request(`${path}/context?start=missing`, { cookie })).status).toBe(404);

  const context = async () => (await (await request(`${path}/context?start=arrive`, { cookie })).json()) as {
    scenario: string; entries: { id: string; order: number }[];
  };
  const before = await context();
  expect(before.scenario).toBe('Ночь');
  expect(before.entries.map(({ id, order }) => [id, order])).toEqual([['keeper', 1], ['shore', 2], ['guest', 3], ['bells', 3]]);

  const updateLoreOrder = (order: number) => request(path, { method: 'PUT', cookie, body: {
    revision: saved.revision, realm: { ...realm, lorebook: realm.lorebook?.map((entry) => entry.id === 'bells' ? { ...entry, order } : entry) },
  } });
  expect((await updateLoreOrder(0)).status).toBe(400);
  expect((await updateLoreOrder(1)).status).toBe(200);
  expect((await context()).entries.map(({ id }) => id)).toEqual(['keeper', 'bells', 'shore', 'guest']);
});

test('persists independently enabled tools for the signed-in account', async () => {
  const cookie = createTestSession('tools-owner');
  const other = createTestSession('tools-other');
  const path = '/settings/tools';
  const set = (id: string, enabled: unknown) => request(`${path}/${id}`, { method: 'PUT', cookie, body: { enabled } });

  expect((await request(path)).status).toBe(401);
  expect(await (await request(path, { cookie })).json()).toEqual({ enabled: [] });
  expect((await set('unknown', true)).status).toBe(400);
  expect((await set('roll_dice', 'true')).status).toBe(400);
  expect(await (await set('roll_dice', true)).json()).toEqual({ enabled: ['roll_dice'] });
  expect(await (await set('test_echo', true)).json()).toEqual({ enabled: ['roll_dice', 'test_echo'] });
  expect(await (await set('roll_dice', false)).json()).toEqual({ enabled: ['test_echo'] });
  expect(await (await request(path, { cookie })).json()).toEqual({ enabled: ['test_echo'] });
  expect(await (await set('resolveCheck', true)).json()).toEqual({ enabled: ['resolveCheck', 'test_echo'] });
  expect(await (await set('getRollDetails', true)).json()).toEqual({ enabled: ['getRollDetails', 'resolveCheck', 'test_echo'] });
  expect(await (await request(path, { cookie: other })).json()).toEqual({ enabled: [] });
});

test('disables a list of tools without changing other permissions or the saved preset', async () => {
  const cookie = createTestSession('disable-tools-owner');
  const other = createTestSession('disable-tools-other');
  const path = '/settings/tools';
  const enabled = ['resolveCheck', 'roll_dice', 'test_echo'];
  const response = await request(`${path}/presets`, { method: 'POST', cookie, body: { name: 'Проверки', enabled, apply: true } });
  expect(response.status).toBe(201);
  const current = await response.json() as ToolsResponse;
  const disable = (disabled: unknown) => request(`${path}/enabled`, { method: 'PATCH', cookie, body: { disabled } });

  expect((await request(`${path}/roll_dice`, { method: 'PUT', cookie: other, body: { enabled: true } })).status).toBe(200);
  expect((await request(`${path}/enabled`, { method: 'PATCH', body: { disabled: enabled } })).status).toBe(401);
  expect((await disable(['roll_dice', 'unknown'])).status).toBe(400);
  expect(await (await request(path, { cookie })).json()).toEqual(current);

  const dice = ['roll_dice', 'resolveCheck', 'getRollDetails'];
  const updated = { ...current, enabled: ['test_echo'] };
  expect(await (await disable(dice)).json()).toEqual(updated);
  expect(await (await disable(dice)).json()).toEqual(updated);
  expect(await (await request(path, { cookie })).json()).toEqual(updated);
  expect(await (await request(path, { cookie: other })).json()).toEqual({ enabled: ['roll_dice'] });
});

test('manages private tool presets and applies or clears enabled tools as a whole', async () => {
  const cookie = createTestSession('presets-owner');
  const other = createTestSession('presets-other');
  const path = '/settings/tools';
  const create = (name: string, enabled: unknown, owner = cookie) => request(`${path}/presets`, {
    method: 'POST', cookie: owner, body: { name, enabled },
  });
  const clear = () => request(`${path}/enabled`, { method: 'DELETE', cookie });

  expect((await create(' ', [])).status).toBe(400);
  expect((await create('Unknown', ['unknown'])).status).toBe(400);
  expect((await create('Duplicate', ['roll_dice', 'roll_dice'])).status).toBe(400);
  const result = await create('  Проверки  ', ['roll_dice', 'resolveCheck']);
  expect(result.status).toBe(201);
  const state = await result.json() as ToolsResponse;
  const preset = state.presets![0]!;
  expect(state).toEqual({ enabled: [], presets: [{ id: preset.id, name: 'Проверки', revision: 0, enabled: ['roll_dice', 'resolveCheck'] }] });
  expect((await create('Проверки', [])).status).toBe(409);
  expect((await create('Проверки', [], other)).status).toBe(201);
  const presetPath = `${path}/presets/${preset.id}`;
  const apply = (owner = cookie) => request(`${presetPath}/apply`, { method: 'PUT', cookie: owner });
  const rename = (name: string, owner = cookie) => request(`${presetPath}/rename`, { method: 'PUT', cookie: owner, body: { name } });
  const copy = (name: string, owner = cookie) => request(`${presetPath}/copy`, { method: 'POST', cookie: owner, body: { name } });
  const update = (enabled: string[], revision: number, owner = cookie) =>
    request(presetPath, { method: 'PUT', cookie: owner, body: { enabled, revision } });
  expect((await apply(other)).status).toBe(404);
  expect((await rename('Подмена', other)).status).toBe(404);
  expect((await copy('Копия', other)).status).toBe(404);
  expect((await update([], 0, other)).status).toBe(404);
  expect((await request(presetPath, { method: 'DELETE', cookie: other, body: { revision: 0 } })).status).toBe(404);
  await request(`${path}/test_echo`, { method: 'PUT', cookie, body: { enabled: true } });
  const active = { ...state, activePresetId: preset.id };
  expect(await (await apply()).json()).toEqual({ ...active, enabled: ['resolveCheck', 'roll_dice'] });
  expect(await (await clear()).json()).toEqual(active);
  expect(await (await clear()).json()).toEqual(active);
  expect(await (await request(path, { cookie })).json()).toEqual(active);

  const copied = await copy('Копия');
  expect(copied.status).toBe(201);
  const copiedState = await copied.json() as ToolsResponse;
  const duplicate = copiedState.presets!.find(({ name }) => name === 'Копия')!;
  expect(copiedState).toMatchObject({ activePresetId: preset.id, enabled: [] });
  expect(duplicate.enabled).toEqual(preset.enabled);
  expect((await rename('Копия')).status).toBe(409);
  expect((await copy('Копия')).status).toBe(409);
  expect(await (await rename('Новые проверки')).json()).toMatchObject({
    activePresetId: preset.id, enabled: [], presets: expect.arrayContaining([{ ...preset, name: 'Новые проверки', revision: 1 }, duplicate]),
  });
  expect(await (await update(['test_echo'], 1)).json()).toMatchObject({
    activePresetId: preset.id, enabled: ['test_echo'],
    presets: expect.arrayContaining([{ ...preset, name: 'Новые проверки', revision: 2, enabled: ['test_echo'] }, duplicate]),
  });
  expect((await update(['roll_dice'], 1)).status).toBe(409);
  expect((await request(presetPath, { method: 'DELETE', cookie, body: { revision: 1 } })).status).toBe(409);
  expect(await (await request(presetPath, { method: 'DELETE', cookie, body: { revision: 2 } })).json()).toEqual({ enabled: ['test_echo'], presets: [duplicate] });
  expect((await apply()).status).toBe(404);
  const createdActive = await request(`${path}/presets`, { method: 'POST', cookie, body: { name: 'Активный', enabled: [], apply: true } });
  expect(createdActive.status).toBe(201);
  const { activePresetId, presets } = await createdActive.json() as ToolsResponse;
  expect(presets?.find(({ id }) => id === activePresetId)).toMatchObject({ name: 'Активный', enabled: [] });
});

test('manages private chat instruction presets and reads the current selection across sessions', async () => {
  const cookie = createTestSession('instructions-owner');
  const other = createTestSession('instructions-other');
  const path = '/settings/instructions';
  const create = (name: string, text: string) => request(`${path}/presets`, { method: 'POST', cookie, body: { name, text } });
  const active = async (session = cookie) => (await request(`${path}/active`, { cookie: session })).json();
  const instruction = 'Говори кратко.\nСохраняй язык игрока.';

  expect((await request(`${path}/active`)).status).toBe(401);
  expect(await active()).toEqual({ text: null });
  const invalidText = await create('Диалог', '  ');
  expect(invalidText.status).toBe(400);
  expect(await invalidText.json()).toEqual({ code: 'instruction_text_invalid', field: 'text' });
  expect((await create('Диалог', 'x'.repeat(instructionPresetTextLimit + 1))).status).toBe(400);
  const created = await create(' Диалог ', `  ${instruction}  `);
  expect(created.status).toBe(201);
  const { activePresetId, presets: [preset] } = await created.json() as InstructionSettings;
  if (!activePresetId || !preset) throw new Error('Expected a new active instruction preset');
  expect(preset).toEqual({ id: activePresetId, name: 'Диалог', text: instruction, revision: 0 });
  expect((await create('Диалог', 'Другая инструкция')).status).toBe(409);
  expect(await active()).toEqual({ text: instruction });
  expect(await active(other)).toEqual({ text: null });
  expect(await (await request(path, { cookie: other })).json()).toEqual({ activePresetId: null, presets: [] });

  const presetPath = `${path}/presets/${activePresetId}`;
  expect((await request(`${presetPath}/apply`, { method: 'PUT', cookie: other })).status).toBe(404);
  expect((await request(presetPath, { method: 'PUT', cookie: other, body: { text: 'Чужой текст', revision: preset.revision } })).status).toBe(404);
  const copied = await request(`${presetPath}/copy`, { method: 'POST', cookie, body: { name: 'Копия' } });
  expect(copied.status).toBe(201);
  const copyState = await copied.json() as InstructionSettings;
  const copy = copyState.presets.find(({ name }) => name === 'Копия')!;
  expect(copyState.activePresetId).toBe(activePresetId);
  expect(copy.text).toBe(instruction);
  const renamed = await request(`${presetPath}/rename`, { method: 'PUT', cookie, body: { name: 'Сцена' } });
  expect(await renamed.json()).toMatchObject({ activePresetId, presets: expect.arrayContaining([{ ...preset, name: 'Сцена', revision: preset.revision + 1 }]) });

  const second = issueTestSession('instructions-owner');
  const copyPath = `${path}/presets/${copy.id}`;
  expect((await request(`${copyPath}/apply`, { method: 'PUT', cookie: second })).status).toBe(200);
  const update = { text: 'Подробно опиши сцену.', revision: copy.revision };
  expect((await request(copyPath, { method: 'PUT', cookie, body: update })).status).toBe(200);
  expect((await request(copyPath, { method: 'PUT', cookie, body: update })).status).toBe(200);
  const stale = await request(copyPath, { method: 'PUT', cookie: second, body: { ...update, text: 'Устаревший черновик' } });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ code: 'preset_conflict' });
  expect(await active(second)).toEqual({ text: update.text });
  expect(await (await request(`${path}/active`, { method: 'DELETE', cookie })).json()).toMatchObject({
    activePresetId: null, presets: expect.arrayContaining([{ ...copy, text: update.text, revision: copy.revision + 1 }]),
  });
  expect(await active(second)).toEqual({ text: null });
  expect((await request(`${copyPath}/apply`, { method: 'PUT', cookie })).status).toBe(200);
  expect((await request(copyPath, { method: 'DELETE', cookie, body: { revision: copy.revision } })).status).toBe(409);
  expect(await (await request(copyPath, { method: 'DELETE', cookie, body: { revision: copy.revision + 1 } })).json()).toEqual({
    activePresetId: null, presets: [{ ...preset, name: 'Сцена', revision: preset.revision + 1 }],
  });

  expect((await request(`${presetPath}/apply`, { method: 'PUT', cookie })).status).toBe(200);
  const imported = await request(`${path}/presets`, { method: 'POST', cookie, body: { name: 'Импорт', text: 'Сохрани стиль.', apply: false } });
  expect(imported.status).toBe(201);
  expect(await imported.json()).toMatchObject({ activePresetId, presets: expect.arrayContaining([
    expect.objectContaining({ name: 'Импорт', text: 'Сохрани стиль.' }),
  ]) });
  expect(await active()).toEqual({ text: instruction });
});

test('preserves modular instruction presets while composing enabled blocks for chat', async () => {
  const cookie = createTestSession('instruction-modules-owner');
  const path = '/settings/instructions';
  const base: InstructionBase = { id: 'base', type: 'base', text: 'Основное правило.' };
  const group: InstructionGroup = { id: 'tone', type: 'group', name: 'Стиль', enabled: false, blocks: [
    { id: 'brief', type: 'block', name: 'Краткость', enabled: true, text: 'Краткий ответ.' },
    { id: 'recap', type: 'block', name: 'Резюме', enabled: false, text: 'Добавь резюме.' },
  ] };
  const create = (sections: object[]) => request(`${path}/presets`, {
    method: 'POST', cookie, body: { name: 'Модульный', sections },
  });
  expect((await create([group])).status).toBe(400);
  expect((await create([base, { ...group, blocks: [group] }])).status).toBe(400);
  expect((await create([base, group, { ...group.blocks[0] }])).status).toBe(400);

  const created = await create([group, base]);
  expect(created.status).toBe(201);
  const { presets: [preset] } = await created.json() as InstructionSettings;
  expect(preset).toMatchObject({ sections: [group, base], text: base.text });
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const prompt = async () => (await request(`${path}/active?chat=${chat.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
  expect((await prompt()).text).toBe(base.text);

  const presetPath = `${path}/presets/${preset!.id}`;
  const save = (sections: object[]) => request(presetPath, {
    method: 'PUT', cookie, body: { revision: preset!.revision, sections },
  });
  const sections = [{ ...group, enabled: true }, base];
  const updated = await save(sections);
  expect(updated.status).toBe(200);
  const text = `${group.blocks[0]!.text}\n\n${base.text}`;
  expect(await updated.json()).toMatchObject({ presets: [{ sections, text }] });
  expect((await prompt()).text).toBe(text);
  expect((await save(sections)).status).toBe(200);
  expect((await save([{ ...sections[0], name: 'Другой стиль' }, base])).status).toBe(409);
  const copy = await request(`${presetPath}/copy`, { method: 'POST', cookie, body: { name: 'Копия' } });
  expect(copy.status).toBe(201);
  expect(await copy.json()).toMatchObject({ presets: expect.arrayContaining([{ id: expect.any(String), revision: 0,
    name: 'Копия', sections, text }]) });

  const imported = createTestSession('instruction-modules-import');
  const realm = await request('/realms', { method: 'POST', cookie: imported, body: {
    specVersion: '0.1.0', id: 'modular-instruction-realm', title: 'Остров', base: 'Начало',
    instructions: { mode: 'replace', preset: { name: 'Модульный', text, sections } },
  } });
  expect(realm.status).toBe(201);
  expect(await (await request(path, { cookie: imported })).json()).toMatchObject({
    activePresetId: null, presets: [{ name: 'Модульный', text, sections }],
  });
});

test('saves, attaches and restores modular presets with all their text disabled', async () => {
  const cookie = createTestSession('inactive-instruction-owner');
  const path = '/settings/instructions';
  const sections = [
    { id: 'base', type: 'base', text: '' },
    { id: 'main', type: 'block', name: 'Main', enabled: false, text: 'Disabled rule.' },
  ];
  const name = 'Inactive instruction';
  const create = (parts: object[]) => request(`${path}/presets`, { method: 'POST', cookie, body: { name, sections: parts } });
  expect((await create(sections.slice(0, 1))).status).toBe(400);
  const created = await create(sections);
  expect(created.status).toBe(201);
  const { presets: [preset] } = await created.json() as InstructionSettings;
  expect(preset).toMatchObject({ name, text: '', sections });
  expect(await (await request(`${path}/active`, { cookie })).json()).toEqual({ text: null });

  const imported = createTestSession('inactive-instruction-import');
  const realm = await request('/realms', { method: 'POST', cookie: imported, body: {
    specVersion: '0.1.0', id: 'inactive-instruction-realm', title: 'Island', base: 'Default context.',
    instructions: { mode: 'replace', preset: { name, text: '', sections } },
  } });
  expect(realm.status).toBe(201);
  const { id: realmId } = await realm.json() as SavedRealm;
  expect(await (await request(path, { cookie: imported })).json()).toMatchObject({
    activePresetId: null, presets: [{ name, text: '', sections }],
  });
  const chat = await (await request('/chats', { method: 'POST', cookie: imported, body: { realmId } })).json() as SavedChat;
  expect(await (await request(`${path}/active?chat=${chat.id}`, { cookie: imported })).json()).toMatchObject({ text: null });
});

test('saves, previews and attaches instruction presets above the old text and request limits', async () => {
  const cookie = createTestSession('large-instruction-owner');
  const path = '/settings/instructions';
  const rendered = 'Я'.repeat(70_000);
  const text = rendered + '{{ user }}';
  const disabled = { id: 'disabled', type: 'block', name: 'Резерв', enabled: false, text: 'Ж'.repeat(30_000) };
  const sections = [{ id: 'base', type: 'base', text }, disabled];
  const created = await request(`${path}/presets`, { method: 'POST', cookie, body: { name: 'Длинный пресет', sections } });
  expect(created.status).toBe(201);
  const { presets: [preset] } = await created.json() as InstructionSettings;
  expect(preset).toMatchObject({ text, sections });
  const preview = await request(`${path}/preview`, { method: 'POST', cookie, body: { text } });
  expect(preview.status).toBe(200);
  expect(await preview.json()).toEqual({ text: rendered });
  const realm = await request('/realms', { method: 'POST', cookie, body: {
    specVersion: '0.1.0', id: 'long-instruction-realm', title: 'Город', base: 'Начало',
    instructions: { mode: 'replace', preset: { id: preset!.id, name: preset!.name, sections, text } },
  } });
  expect(realm.status).toBe(201);
  const { id: realmId } = await realm.json() as SavedRealm;
  const chat = await (await request('/chats', { method: 'POST', cookie, body: { realmId } })).json() as SavedChat;
  const response = await request(`${path}/active?chat=${chat.id}`, { cookie });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ text: rendered });
});

test('stores chats by account and rejects stale writes without losing the saved history', async () => {
  await register('chat-owner');
  await register('chat-other');
  const cookie = sessionCookie(await login('chat-owner')).token;
  const other = sessionCookie(await login('chat-other')).token;
  const create = await request('/chats', { method: 'POST', cookie });
  expect(create.status).toBe(201);
  const first = await create.json() as SavedChat;
  const { personaSelection, ...second } = await (await request('/chats', { method: 'POST', cookie })).json() as ChatNavigationResult;
  expect(personaSelection).toEqual({ id: null });
  const snapshot: ChatSnapshot = { revision: 0, messages: [
    { id: 1, role: 'user', text: 'Первая строка\nвторая строка', time: 1 },
    { id: 2, role: 'assistant', text: 'Ответ', reasoning: 'Сопоставляю варианты.', time: 2 },
    { id: 3, role: 'assistant', text: '🎲', time: 3, reasoningBlocks: [
      { text: 'Выбираю проверку.', textOffset: 0 },
      { text: 'Смотрю на результат.', textOffset: 2, afterToolCallId: 'dice-1' },
    ], toolCalls: [
      { id: 'dice-1', name: 'roll_dice', arguments: { rolls: { attack: 'd20' } },
        result: { rollId: 'dice-1', values: { attack: 13 }, details: [{ dice: [{ results: [13] }] }] },
        modelResult: { rollId: 'dice-1', values: { attack: 13 } }, textOffset: 2 },
    ] },
  ] };
  const path = `/chats/${first.id}`;
  const save = (cookie: string, body = snapshot) => request(path, { method: 'PUT', cookie, body });
  expect((await request(path, { cookie: other })).status).toBe(404);
  expect((await save(other)).status).toBe(404);
  expect(await (await request('/chats', { cookie: other })).json()).toEqual([]);
  expect((await save(cookie, { ...snapshot, messages: [{ ...snapshot.messages[2]!, role: 'user' }] })).status).toBe(400);
  const splitEmoji = structuredClone(snapshot);
  splitEmoji.messages[2]!.toolCalls![0]!.textOffset = 1;
  expect((await save(cookie, splitEmoji)).status).toBe(400);
  const unknownCall = structuredClone(snapshot);
  unknownCall.messages[2]!.reasoningBlocks![1]!.afterToolCallId = 'other-call';
  expect((await save(cookie, unknownCall)).status).toBe(400);
  const stored = await (await save(cookie)).json() as SavedChat;
  expect(stored).toMatchObject({ revision: 1, title: new Date(first.createdAt).toISOString().slice(0, 10), createdAt: first.createdAt, messages: snapshot.messages });
  expect(await (await save(cookie)).json()).toEqual(stored);
  expect((await save(cookie, { ...snapshot, messages: [] })).status).toBe(409);
  expect(await (await request(path, { cookie })).json()).toEqual(stored);
  expect(await (await request(`/chats/${second.id}`, { cookie })).json()).toEqual(second);
  expect(await (await request('/chats', { cookie })).json()).toContainEqual({
    id: first.id, title: stored.title, createdAt: first.createdAt, updatedAt: stored.updatedAt, revision: stored.revision, lastMessage: '🎲',
  });
  expect((await request('/auth/account', { method: 'DELETE', cookie, body: { username: 'chat-owner', currentPassword: password } })).status).toBe(204);
  expect(db.query('SELECT id FROM chats').all()).toEqual([]);
});

test('renames an owned chat independently of history and deletes its activity with the chat', async () => {
  const cookie = createTestSession('activity-owner');
  const other = createTestSession('activity-other');
  const { id } = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${id}`;
  const rename = (cookie: string, title: string) => request(`${path}/title`, { method: 'PUT', cookie, body: { title } });
  const remove = (cookie: string, revision = 1) => request(path, { method: 'DELETE', cookie, body: { revision } });
  const copy = (cookie: string, id: string) => request(`${path}/copy`, { method: 'POST', cookie, body: { id } });
  const snapshot: ChatSnapshot = {
    revision: 0, messages: [{ id: 1, role: 'user', text: 'Первое сообщение', time: 1 }],
    activity: { promptId: 1, entries: [{ id: '1', kind: 'model', time: 2, status: 'failed', details: { error: 'timeout' } }] },
  };
  const save = (body = snapshot) => request(path, { method: 'PUT', cookie, body });

  expect((await rename(other, 'Чужой чат')).status).toBe(404);
  expect((await remove(other)).status).toBe(404);
  expect((await copy(other, '0'.repeat(32))).status).toBe(404);
  expect((await copy(cookie, 'existing-id')).status).toBe(400);
  for (const title of [' '.repeat(10), 'Первый\tвторой', '\uD800', '🌙'.repeat(65)]) {
    const invalid = await rename(cookie, title);
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ code: 'chat_title_invalid', field: 'title' });
  }
  expect(await (await rename(cookie, '  Хроника  ')).json()).toMatchObject({ id, title: 'Хроника' });
  expect((await save({ ...snapshot, activity: { ...snapshot.activity!, promptId: 99 } })).status).toBe(400);
  const committed = await (await save()).json() as SavedChat;
  expect(committed).toMatchObject({ title: 'Хроника', revision: 1 });
  expect(await (await save()).json()).toEqual(committed);
  expect(await (await request(path, { cookie })).json()).toEqual({ ...committed, activity: [snapshot.activity] });
  expect(await (await request('/chats', { cookie })).json()).toMatchObject([{ id, title: 'Хроника' }]);

  const copyId = '0'.repeat(32);
  const copyResponse = await copy(cookie, copyId);
  expect(copyResponse.status).toBe(201);
  const copiedSummary = await copyResponse.json() as ChatListItem;
  expect(copiedSummary).toMatchObject({ id: copyId, title: 'Хроника', lastMessage: 'Первое сообщение' });
  expect(await (await copy(cookie, copyId)).json()).toEqual(copiedSummary);
  expect((await request(`/chats/${copyId}/copy`, { method: 'POST', cookie, body: { id: copyId } })).status).toBe(409);

  expect((await remove(cookie, 0)).status).toBe(409);
  expect((await remove(cookie)).status).toBe(204);
  expect((await request(path, { cookie })).status).toBe(404);
  expect(await (await request(`/chats/${copyId}`, { cookie })).json()).toMatchObject({
    revision: 0, messages: snapshot.messages, activity: [snapshot.activity], createdAt: copiedSummary.createdAt,
  });
  expect((await request(`/chats/${copyId}`, { method: 'DELETE', cookie, body: { revision: 0 } })).status).toBe(204);
  expect(db.query('SELECT * FROM chat_activity').all()).toEqual([]);
});

test('registers, issues a revocable session and persists it only with auto-login', async () => {
  const registration = await register('Алиса');
  expect(registration.status).toBe(201);
  expect(registration.headers.get('Set-Cookie')).toBeNull();
  const duplicate = await register('АЛИСА');
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ code: 'username_taken', field: 'username' });
  const account = db.query<{ password_hash: string }, []>('SELECT password_hash FROM users').get();
  expect(account?.password_hash).toStartWith('$argon2id$');
  const guest = await request('/auth/session');
  expect(guest.status).toBe(401);
  expect(await guest.json()).toEqual({ code: 'auth_required' });
  expect((await request('/auth/login', { method: 'POST', body: { username: 'Алиса', password: 'wrong password' } })).status).toBe(401);
  expect((await request('/auth/login', {
    method: 'POST', withHeader: false, body: { username: 'Алиса', password },
  })).status).toBe(403);

  const ordinary = sessionCookie(await login('алиса'));
  expect(ordinary.header).toContain('__Host-kuroko_session=');
  expect(ordinary.header).toContain('Secure');
  expect(ordinary.header).toContain('HttpOnly');
  expect(ordinary.header).toContain('SameSite=Strict');
  expect(ordinary.header).not.toContain('Max-Age');
  expect((await request('/auth/session', { cookie: ordinary.token })).status).toBe(200);

  const remembered = sessionCookie(await login('алиса', true, ordinary.token));
  expect(remembered.header).toContain('Max-Age=2592000');
  expect((await request('/auth/session', { cookie: ordinary.token })).status).toBe(401);
  expect((await request('/auth/session', { cookie: remembered.token })).status).toBe(200);

  const logout = await request('/auth/logout', { method: 'POST', cookie: remembered.token });
  expect(logout.status).toBe(204);
  expect(db.query('SELECT token_hash FROM sessions').all()).toEqual([]);
  expect((await request('/auth/session', { cookie: remembered.token })).status).toBe(401);
});

const connectionPath = '/settings/connection';

function addKey(cookie: string, provider: string, name: string, apiKey: string) {
  return request(`${connectionPath}/keys/${provider}`, { method: 'POST', cookie, body: { name, apiKey } });
}

test('stores provider keys encrypted and returns only metadata even to their owner', async () => {
  const ownerCookie = createTestSession('owner');
  const otherCookie = createTestSession('other');
  const owner = await request('/auth/session', { cookie: ownerCookie });
  expect(owner.status).toBe(200);
  const { id: account } = await owner.json() as { id: number };
  const apiKey = 'secret-api-key-for-test';
  const name = 'Основной ключ';
  const keysPath = `${connectionPath}/keys/openai`;

  expect((await request(keysPath, { method: 'POST', body: { name, apiKey } })).status).toBe(401);
  expect((await addKey(ownerCookie, 'openai', apiKey, apiKey)).status).toBe(400);
  const created = await addKey(ownerCookie, 'openai', name, apiKey);
  expect(created.status).toBe(201);
  expect(created.headers.get('Cache-Control')).toBe('no-store');
  const summary = await created.json() as ProviderKey;
  expect(summary).toEqual({ id: expect.any(String), name, provider: 'openai' });
  const stored = db.query<{ encrypted_value: Uint8Array }, []>('SELECT encrypted_value FROM secrets').get();
  expect(stored?.encrypted_value).toBeInstanceOf(Uint8Array);
  expect(Buffer.from(stored!.encrypted_value).includes(apiKey)).toBe(false);

  expect(await (await request(connectionPath, { cookie: ownerCookie })).json()).toEqual({ activePresetId: null, presets: [], keys: [summary] });
  expect(await (await request(connectionPath, { cookie: otherCookie })).json()).toEqual({ activePresetId: null, presets: [], keys: [] });
  expect((await request(connectionPath, { cookie: otherCookie, account })).status).toBe(401);
  expect((await request(`/secrets/${summary.id}`, { cookie: ownerCookie })).status).toBe(404);
  expect((await request(`${keysPath}/${summary.id}`, { cookie: ownerCookie })).status).toBe(404);
  expect((await request(`${keysPath}/${summary.id}`, { method: 'DELETE', cookie: otherCookie })).status).toBe(404);
  expect((await request(`${connectionPath}/keys/gemini/${summary.id}`, { method: 'DELETE', cookie: ownerCookie })).status).toBe(404);
  expect((await addKey(ownerCookie, 'openai', name, 'another-key')).status).toBe(409);
  expect((await addKey(ownerCookie, 'gemini', name, 'another-key')).status).toBe(201);
});

test('changes the password once, revokes all sessions and preserves the vault', async () => {
  expect((await register('owner')).status).toBe(201);
  const first = sessionCookie(await login('owner')).token;
  const second = sessionCookie(await login('owner', true)).token;
  const newPassword = 'replacement-passphrase';
  const body = { currentPassword: password, newPassword };
  const path = '/auth/password';
  expect((await addKey(first, 'openai', 'Saved key', 'test-vault-value')).status).toBe(201);
  expect((await request(path, { method: 'PUT', body })).status).toBe(401);
  expect((await request(path, { method: 'PUT', cookie: first, body: { ...body, newPassword: 'short' } })).status).toBe(400);
  const invalid = await request(path, { method: 'PUT', cookie: first, body: { ...body, currentPassword: 'wrong' } });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ field: 'currentPassword' });

  const responses = await Promise.all([first, second].map((cookie) => request(path, { method: 'PUT', cookie, body })));
  expect(responses.map(({ status }) => status).sort()).toEqual([204, 401]);
  expect(responses.find(({ status }) => status === 204)?.headers.get('set-cookie')).toContain('__Host-kuroko_session=;');
  expect((await request('/auth/session', { cookie: first })).status).toBe(401);
  expect((await request('/auth/session', { cookie: second })).status).toBe(401);
  expect((await login('owner')).status).toBe(401);

  const nextLogin = await request('/auth/login', { method: 'POST', body: { username: 'owner', password: newPassword } });
  expect(nextLogin.status).toBe(200);
  const list = await request(connectionPath, { cookie: sessionCookie(nextLogin).token });
  expect(await list.json()).toMatchObject({ keys: [{ id: expect.any(String), name: 'Saved key', provider: 'openai' }] });
});

test('validates chat settings and stores them for the signed-in account only', async () => {
  const path = '/settings/chat';
  const owner = createTestSession('owner');
  const other = createTestSession('other');
  const { id: account } = await (await request('/auth/session', { cookie: owner })).json() as { id: number };
  const settings = {
    fontSize: 20, width: 1088, userSide: 'left',
    colors: { light: { speech: '#891d39' }, dark: { text: '#DEDCF6', quote: '#d5abf8' } },
  };

  expect((await request(path)).status).toBe(401);
  expect((await request(path, { method: 'PUT', body: settings })).status).toBe(401);
  expect((await request(path, { method: 'PUT', cookie: owner, body: settings, withHeader: false })).status).toBe(403);
  expect((await request(path, { method: 'PUT', cookie: other, account, body: settings })).status).toBe(401);
  expect(await (await request(path, { cookie: owner })).json()).toEqual({ settings: null });

  const saved = await request(path, { method: 'PUT', cookie: owner, body: settings });
  expect(saved.status).toBe(200);
  const expected = { ...settings, colors: { ...settings.colors, dark: { ...settings.colors.dark, text: '#dedcf6' } } };
  expect(await saved.json()).toEqual({ settings: expected });

  for (const invalid of [
    { ...settings, fontSize: 27 }, { ...settings, width: 1087 }, { ...settings, userSide: 'center' },
    { ...settings, colors: { light: [], dark: {} } }, { ...settings, colors: { light: { speech: 'blue' }, dark: {} } },
  ]) {
    expect((await request(path, { method: 'PUT', cookie: owner, body: invalid })).status).toBe(400);
  }

  const secondSession = issueTestSession('owner');
  expect(await (await request(path, { cookie: secondSession })).json()).toEqual({ settings: expected });
  expect(await (await request(path, { cookie: other })).json()).toEqual({ settings: null });
  expect((await request(path, { method: 'PUT', cookie: secondSession, body: defaultChatSettings })).status).toBe(200);
  expect(await (await request(path, { cookie: owner })).json()).toEqual({ settings: defaultChatSettings });
});

test('manages and applies connection presets and unlinks a deleted key from all of them', async () => {
  const path = `${connectionPath}/presets`;
  const cookie = createTestSession('owner');
  const otherCookie = createTestSession('other');
  const settings = { model: 'model-id', contextTokens: 32768, responseTokens: 2000, temperature: 0.7, topP: 0.95, topK: null };
  const apiKey = 'sk-example-key-for-test';
  const key = await (await addKey(cookie, 'openai', 'Основной', apiKey)).json() as { id: string };
  const body = { name: 'Длинная сцена', provider: 'openai', settings, keyId: key.id };
  expect((await request(path, { method: 'POST', body })).status).toBe(401);
  expect((await request(path, { method: 'POST', cookie, body: { ...body, settings: { ...settings, contextTokens: 3.5 } } })).status).toBe(400);
  expect((await request(path, { method: 'POST', cookie: otherCookie, body })).status).toBe(404);
  expect((await request(path, { method: 'POST', cookie, body: { ...body, provider: 'gemini' } })).status).toBe(404);

  const saved = await request(path, { method: 'POST', cookie, body });
  expect(saved.status).toBe(201);
  const payload = await saved.text();
  expect(payload).not.toContain(apiKey);
  const firstId = JSON.parse(payload).activePresetId as string;
  expect(JSON.parse(payload).presets).toEqual([{ ...settings, name: body.name, id: firstId, provider: 'openai', keyId: key.id, revision: 0 }]);
  expect((await request(path, { method: 'POST', cookie, body })).status).toBe(409);

  const second = { ...body, name: 'Короткая сцена', settings: { ...settings, responseTokens: 500 } };
  const created = await request(path, { method: 'POST', cookie, body: second });
  expect(created.status).toBe(201);
  const { activePresetId: secondId } = await created.json() as { activePresetId: string };
  expect(secondId).not.toBe(firstId);
  const applyFirst = (owner = cookie) => request(`${path}/${firstId}/apply`, { method: 'PUT', cookie: owner });
  const renameFirst = (name: string, owner = cookie) =>
    request(`${path}/${firstId}/rename`, { method: 'PUT', cookie: owner, body: { name } });
  const copyFirst = (name: string, owner = cookie) =>
    request(`${path}/${firstId}/copy`, { method: 'POST', cookie: owner, body: { name } });
  expect((await applyFirst(otherCookie)).status).toBe(404);
  expect((await renameFirst('Подмена', otherCookie)).status).toBe(404);
  expect((await copyFirst('Копия', otherCookie)).status).toBe(404);
  expect((await renameFirst(second.name)).status).toBe(409);
  expect(await (await renameFirst('Переименованная сцена')).json()).toMatchObject({
    activePresetId: secondId, presets: expect.arrayContaining([
      expect.objectContaining({ id: firstId, name: 'Переименованная сцена', responseTokens: 2000 }),
    ]),
  });
  const copied = await copyFirst('Копия');
  expect(copied.status).toBe(201);
  const copiedState = await copied.json() as ConnectionState;
  expect(copiedState.activePresetId).toBe(secondId);
  expect(copiedState.presets.find(({ name }) => name === 'Копия')).toMatchObject({ ...settings, provider: 'openai', keyId: key.id });
  expect((await copyFirst('Копия')).status).toBe(409);
  expect(await (await applyFirst()).json()).toMatchObject({ activePresetId: firstId });
  expect(await (await request(connectionPath, { cookie })).json()).toMatchObject({ activePresetId: firstId });
  const update = { provider: body.provider, keyId: key.id, settings: { ...settings, model: 'new-model' }, revision: 1 };
  const secondSession = issueTestSession('owner');
  expect((await request(`${path}/${firstId}`, { method: 'PUT', cookie: otherCookie, body: update })).status).toBe(404);
  expect((await request(`${path}/${firstId}`, { method: 'DELETE', cookie: otherCookie, body: { revision: 1 } })).status).toBe(404);
  const updated = await request(`${path}/${firstId}`, {
    method: 'PUT', cookie, body: { ...update, name: body.name },
  });
  expect(await updated.json()).toMatchObject({ activePresetId: firstId, presets: expect.arrayContaining([
    expect.objectContaining({ id: firstId, name: 'Переименованная сцена', model: update.settings.model, revision: 2 }),
    expect.objectContaining({ id: secondId, name: second.name, responseTokens: 500 }),
  ]) });

  const stale = await request(`${path}/${firstId}`, {
    method: 'PUT', cookie: secondSession, body: { ...update, settings },
  });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ code: 'preset_conflict' });

  const unlinked = await request(`${connectionPath}/keys/openai/${key.id}`, { method: 'DELETE', cookie });
  expect(await unlinked.json()).toMatchObject({ activePresetId: firstId, keys: [], presets: expect.arrayContaining([
    expect.objectContaining({ id: firstId, keyId: null, revision: 3 }), expect.objectContaining({ id: secondId, keyId: null, revision: 1 }),
  ]) });
  expect(db.query('SELECT id FROM secrets').all()).toEqual([]);
  expect((await request(`${path}/${firstId}`, { method: 'DELETE', cookie })).status).toBe(400);
  expect((await request(`${path}/${firstId}`, { method: 'DELETE', cookie, body: { revision: 2 } })).status).toBe(409);
  expect(await (await request(`${path}/${firstId}`, { method: 'DELETE', cookie, body: { revision: 3 } })).json()).toMatchObject({
    activePresetId: null, presets: expect.arrayContaining([expect.objectContaining({ id: secondId })]),
  });
});

test('loads models with the selected provider’s stored key without echoing provider data that contains its value', async () => {
  const cookie = createTestSession('model-tester');
  const modelsPath = '/settings/connection/models';
  const apiKey = 'api-key-for-catalog-test';
  const keyIds = new Map<string, string>();
  for (const provider of ['openai', 'openrouter', 'anthropic', 'gemini']) {
    const reply = await addKey(cookie, provider, 'Key for catalog', apiKey);
    expect(reply.status).toBe(201);
    const { id } = await reply.json() as ProviderKey;
    keyIds.set(provider, id);
  }
  const genuineFetch = fetch;
  const upstream: { url: URL; init?: RequestInit }[] = [];
  const mockFetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof input === 'string' && input.startsWith(baseUrl)) return genuineFetch(input, init);
    const url = new URL(String(input));
    upstream.push({ url, init });
    if (url.host === 'generativelanguage.googleapis.com') {
      const name = url.searchParams.has('pageToken') ? 'models/gemini-second' : 'models/gemini-first';
      const nextPageToken = url.searchParams.has('pageToken') ? undefined : 'page-2';
      return Promise.resolve(Response.json({ nextPageToken, models: [
        { name, supportedGenerationMethods: ['generateContent'], inputTokenLimit: 8192, outputTokenLimit: 2048,
          topP: 0.95, topK: nextPageToken ? 64 : undefined },
        { name: 'models/embedding-only', supportedGenerationMethods: ['embedContent'] },
      ] }));
    }
    if (url.host === 'api.anthropic.com') {
      const firstPage = !url.searchParams.has('after_id');
      const id = firstPage ? 'claude-first' : 'claude-second';
      return Promise.resolve(Response.json({
        data: [{ id, max_input_tokens: 8192, max_tokens: 2048 }], has_more: firstPage, last_id: id,
      }));
    }
    if (url.host === 'openrouter.ai') {
      return Promise.resolve(Response.json({ data: [{
        id: 'author/model:free', context_length: 8192, supported_parameters: ['reasoning', 'temperature', null],
        reasoning: { supported_efforts: ['none', 'high', 'low', 'invalid'], mandatory: true, supports_max_tokens: true },
      }, { id: `echo-${apiKey}` }] }));
    }
    return Promise.resolve(Response.json({ error: `Provider included ${apiKey} in its error` }, { status: 401 }));
  };
  const mocked = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(mockFetch, { preconnect: genuineFetch.preconnect }));

  try {
    const catalog = (provider: string, keyId = keyIds.get(provider)) => request(modelsPath, { method: 'POST', cookie, body: { provider, keyId } });
    expect((await catalog('https://example.com')).status).toBe(400);
    expect((await catalog('openai', keyIds.get('gemini'))).status).toBe(404);
    expect((await request(modelsPath, { method: 'POST', cookie, body: { provider: 'openai', credential: { apiKey } } })).status).toBe(400);
    expect(await (await catalog('gemini')).json()).toEqual({ models: [
      { id: 'gemini-first', inputLimit: 8192, outputLimit: 2048, supportsTopK: true },
      { id: 'gemini-second', inputLimit: 8192, outputLimit: 2048, supportsTopK: false },
    ] });
    expect(upstream[0]?.url.searchParams.has('key')).toBe(false);
    expect(new Headers(upstream[0]?.init?.headers).get('x-goog-api-key')).toBe(apiKey);
    expect(upstream[1]?.url.searchParams.get('pageToken')).toBe('page-2');
    expect(await (await catalog('anthropic')).json()).toEqual({ models: [
      { id: 'claude-first', inputLimit: 8192, outputLimit: 2048 }, { id: 'claude-second', inputLimit: 8192, outputLimit: 2048 },
    ] });
    expect(new Headers(upstream[2]?.init?.headers).get('x-api-key')).toBe(apiKey);
    expect(upstream[3]?.url.searchParams.get('after_id')).toBe('claude-first');
    expect(await (await catalog('openrouter')).json()).toEqual({ models: [{
      id: 'author/model:free', contextLimit: 8192, supportedParameters: ['reasoning', 'temperature'],
      reasoning: { efforts: ['low', 'high'], budget: true },
    }] });
    expect(upstream[4]?.url.pathname).toBe('/api/v1/models/user');
    expect(new Headers(upstream[4]?.init?.headers).get('Authorization')).toBe(`Bearer ${apiKey}`);
    const rejected = await catalog('openai');
    expect(rejected.status).toBe(422);
    expect(await rejected.text()).not.toContain(apiKey);
    expect(upstream.every(({ init }) => init?.redirect === 'error')).toBe(true);
    expect(db.query('SELECT id FROM secrets').all()).toHaveLength(4);
  } finally {
    mocked.mockRestore();
  }
});

const generatePath = '/llm/generate';
const greeting = [{ role: 'user', content: 'Привет' }] satisfies LlmRequest['messages'];

async function saveGenerationPreset(cookie: string, provider: string, apiKey: string, model = 'test-model', contextTokens = 12) {
  const key = await (await addKey(cookie, provider, 'Generation key', apiKey)).json() as ProviderKey;
  const saved = await request(`${connectionPath}/presets`, { method: 'POST', cookie, body: {
    name: provider, provider, keyId: key.id,
    settings: { ...defaultConnectionSettings, model, responseTokens: 100, contextTokens, temperature: 0.5 },
  } });
  expect(saved.status).toBe(201);
  const { activePresetId } = await saved.json() as { activePresetId: string };
  return activePresetId;
}

function mockGeneration(respond: (url: URL, init?: RequestInit) => Response | Promise<Response>) {
  const genuineFetch = fetch;
  return spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      return typeof input === 'string' && input.startsWith(baseUrl)
        ? genuineFetch(input, init)
        : Promise.resolve(respond(new URL(String(input)), init));
    },
    { preconnect: genuineFetch.preconnect },
  ));
}

const harborScene = { location: 'Гавань', participants: ['Ира'], situation: 'Ира ждёт у причала.', openThreads: ['Найти ключ'] } satisfies ChatSceneState;
const workersPath = '/settings/workers';

const workerName = 'Состояние сцены';

function createWorker(cookie: string, body: SceneWorkerUpdate & { name?: string }) {
  return request(workersPath, { method: 'POST', cookie, body: { type: 'scene', name: workerName, ...body } });
}

async function firstWorker(cookie: string) {
  const worker = (await readWorkers(cookie)).workers[0];
  if (worker?.type !== 'scene') throw new Error('Expected a saved scene worker');
  return worker;
}

function mutateWorker(cookie: string, id: string, revision: number, body: object, method = 'PUT') {
  return request(`${workersPath}/${id}`, { method, cookie, body: { ...body, revision } });
}

async function updateFirstWorker(cookie: string, body: object) {
  const { id, revision } = await firstWorker(cookie);
  return mutateWorker(cookie, id, revision, body);
}

async function updateSceneWorker(cookie: string, body: SceneWorkerUpdate) {
  const exists = (await readWorkers(cookie)).workers.length > 0;
  const response = exists ? await updateFirstWorker(cookie, body) : await createWorker(cookie, body);
  expect(response.status).toBe(exists ? 200 : 201);
  return response.json() as Promise<WorkersState>;
}

async function readWorkers(cookie: string) {
  const response = await request(workersPath, { cookie });
  expect(response.status).toBe(200);
  return response.json() as Promise<WorkersState>;
}

function sceneCompletion(state: JsonObject = harborScene) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(state) }, finish_reason: 'stop' }] });
}

async function waitForScene(read: () => Promise<ActiveChatInstruction>, expected: string | ((state: ChatSceneState) => boolean)) {
  const matches = typeof expected === 'string' ? (state: ChatSceneState) => sceneSnapshotData(state).location === expected : expected;
  for (let attempt = 0; attempt < 60; attempt++) {
    const scene = (await read()).scenes?.find(({ state }) => matches(state));
    if (scene) return scene;
    await Bun.sleep(50);
  }
  throw new Error('Expected a matching scene snapshot');
}

test('runs the scene worker after saved replies and rejects a snapshot from an inactive reply variant', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('scene-owner');
  await saveGenerationPreset(cookie, 'openai', 'scene-test-key');
  await updateSceneWorker(cookie, { enabled: true });
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const save = async (snapshot: ChatSnapshot) => {
    const response = await request(path, { method: 'PUT', cookie, body: snapshot });
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };
  const prompt = async (replace = '') => (await request(`/settings/instructions/active?chat=${created.id}${replace}`, { cookie })).json() as Promise<ActiveChatInstruction>;
  const player = { id: 1, role: 'user', text: 'Ищу Иру.', time: 1 } as const;
  const harbor = { id: 2, role: 'assistant', text: 'Ира ждёт у причала.', time: 2 } as const;
  const other = { ...harbor, text: 'Ира ждёт на башне.', time: 3 };
  const inFlight = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let workerCalls = 0;
  const mock = mockGeneration(async (_url, init) => {
    workerCalls++;
    const { messages, stream, tools } = JSON.parse(String(init?.body)) as { messages: { content: string }[]; stream: boolean; tools?: unknown[] };
    expect(stream).toBe(false);
    expect(tools).toBeUndefined();
    const source = JSON.parse(messages[1]!.content) as { previous: ChatSceneState | null; dialogue: { text: string }[] };
    expect(source.previous).toBeNull();
    if (source.dialogue.at(-1)?.text === harbor.text) {
      if (workerCalls === 1) {
        inFlight.resolve();
        await new Promise<never>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      await release.promise;
      return sceneCompletion();
    }
    expect(source.dialogue.at(-1)?.text).toBe(other.text);
    return sceneCompletion({ ...harborScene, location: 'Башня', situation: other.text });
  });
  try {
    const saved = await save({ revision: created.revision, messages: [player, harbor] });
    await Promise.race([inFlight.promise, Bun.sleep(2000).then(() => { throw new Error('Worker did not start'); })]);
    expect((await prompt()).scenes).toBeUndefined();
    await restartWithSceneWorker();
    release.resolve();
    expect(await waitForScene(prompt, 'Гавань')).toMatchObject({ throughMessageId: 2, state: harborScene });
    expect((await prompt('&replace=2')).scenes).toBeUndefined();

    const regenerated = await save({ revision: saved.revision, messages: [player, other], replaceId: 2 });
    const selectedScene = (await prompt()).scenes?.[0];
    expect(selectedScene && sceneSnapshotData(selectedScene.state).location).not.toBe('Гавань');
    await waitForScene(prompt, 'Башня');
    expect((await firstWorker(cookie)).recentResults).toEqual([{
      chatId: created.id, chatTitle: created.title, createdAt: expect.any(Number),
      state: { ...harborScene, location: 'Башня', situation: other.text },
    }]);
    const restored = await request(`${path}/reply-variant`, { method: 'PUT', cookie, body: { revision: regenerated.revision, replyId: 2, index: 0 } });
    expect(restored.status).toBe(200);
    const { revision, messages } = await restored.json() as SavedChat;
    const currentWorker = await request(`${path}/workers?details=1`, { cookie });
    expect(await currentWorker.json()).toMatchObject({ workers: [{ snapshot: { throughMessageId: 2, state: harborScene } }] });
    const followUp = { id: 3, role: 'user', text: 'Спрашиваю Иру про ключ.', time: 4 } as const;
    const next = await save({ revision, messages: [...messages, followUp] });
    const scene = (await prompt()).scenes?.[0];
    expect(scene && sceneSnapshotData(scene.state).location).toBe('Гавань');
    expect(workerCalls).toBe(3);
    expect((await request(path, { method: 'DELETE', cookie, body: { revision: next.revision } })).status).toBe(204);
    expect(db.query('SELECT * FROM worker_results').all()).toEqual([]);
  } finally {
    release.resolve();
    mock.mockRestore();
  }
});

test('reviews the memory campaign incrementally and keeps facts tied to the selected reply version', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('memory-owner');
  const outsider = createTestSession('memory-outsider');
  await saveGenerationPreset(cookie, 'openai', 'memory-test-key', 'gpt-4o', 32_768);
  const campaign = await loadCampaign();
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const memoryPath = `${path}/memory`;
  const save = async (snapshot: ChatSnapshot) => {
    const response = await request(path, { method: 'PUT', cookie, body: snapshot });
    expect(response.status).toBe(200);
    return response.json() as Promise<SavedChat>;
  };
  const branch = async (revision: number, index: number) => {
    const response = await request(`${path}/reply-variant`, { method: 'PUT', cookie, body: { revision, replyId: 217, index } });
    expect(response.status).toBe(200);
    return response.json() as Promise<SavedChat>;
  };
  const status = async () => (await request(memoryPath, { cookie })).json() as Promise<ChatMemory>;
  const start = async () => {
    const response = await request(`${memoryPath}/review`, { method: 'POST', cookie });
    expect(response.status).toBe(202);
    return response.json() as Promise<ChatMemory>;
  };
  const apply = (revision: number, reviewId: string, ...proposalIds: string[]) => request(`${memoryPath}/apply`, {
    method: 'POST', cookie, body: { revision, reviewId, proposalIds },
  });
  const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await predicate()) return;
      await Bun.sleep(100);
    }
    throw new Error('Memory worker did not reach the expected state');
  };

  expect((await request(memoryPath, { cookie: outsider })).status).toBe(404);
  expect((await request(`${memoryPath}/review`, { method: 'POST', cookie })).status).toBe(400);
  const full = await save({ revision: created.revision, messages: campaign.messages });
  const regenerated = await save({ revision: full.revision, replaceId: 217, messages: [...full.messages.slice(0, -1), campaign.alternate] });
  const main = await branch(regenerated.revision, 0);
  const candidates = [
    { text: 'Тома принял подлинник книги эвакуации в 05:40.', evidence: [{ messageId: 153, quote: 'в 05:40 третьего дня, до первого рассветного звонка в 05:55' }] },
    { text: 'Папка «Сухой берег» у Томы Веля.', evidence: [{ messageId: 217, quote: 'Папка «Сухой берег» передана Томе Велю' }] },
  ];
  const tail = [{ id: 218, role: 'user', text: 'Спрашиваю о заседании.', time: campaign.alternate.time + 1000 },
    { id: 219, role: 'assistant', text: 'Заседание назначили на полдень.', time: campaign.alternate.time + 2000 }] satisfies ChatMessage[];
  const later = [{ id: 220, role: 'user', text: 'Ищу место заседания.', time: campaign.alternate.time + 3000 },
    { id: 221, role: 'assistant', text: 'Заседание пройдёт в архиве.', time: campaign.alternate.time + 4000 }] satisfies ChatMessage[];
  const alternate = { text: 'Папка «Сухой берег» у Яны Тир.',
    evidence: [{ messageId: 217, quote: 'Папка «Сухой берег» передана Яне Тир' }] };
  const added = { text: tail[1]!.text, evidence: [{ messageId: 219, quote: tail[1]!.text }] };
  const available = [...candidates, alternate, added];
  const seen = new Set<number>();
  const reconciled: (typeof candidates)[] = [];
  let extractionCount = 0;
  let hold = false;
  let waiting = false;
  const release = Promise.withResolvers<void>();
  const mock = mockGeneration(async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = JSON.parse(messages[1]!.content) as { dialogue?: ChatMessage[]; candidates?: typeof candidates };
    if (!input.dialogue) {
      const proposedFacts = input.candidates ?? [];
      reconciled.push(proposedFacts);
      return sceneCompletion({ proposals: proposedFacts.map((fact) => ({ ...fact, op: 'add', targets: [] })) });
    }
    extractionCount++;
    for (const { id } of input.dialogue) seen.add(id);
    if (hold) {
      waiting = true;
      await release.promise;
    }
    return sceneCompletion({ facts: available.filter(({ evidence }) =>
      input.dialogue!.some(({ id, text }) => id === evidence[0]!.messageId && text.includes(evidence[0]!.quote))) });
  });
  try {
    const initial = await start();
    expect(initial.review?.phase).toBe('queued');
    expect((await start()).review?.id).toBe(initial.review?.id);
    await waitFor(async () => (await status()).review?.phase === 'ready');
    const ready = (await status()).review!;
    expect(reconciled).toEqual([candidates]);
    expect(seen.size).toBe(217);
    expect(extractionCount).toBeGreaterThan(1);
    expect((await readWorkers(cookie)).workers).toEqual([]);
    const [book, folder] = ready.proposals;
    expect(book?.evidence[0]?.messageId).toBe(153);
    expect(folder?.evidence[0]?.messageId).toBe(217);
    expect((await apply(0, ready.id, folder!.id)).status).toBe(200);

    const alt = await branch(main.revision, 1);
    expect(await status()).toMatchObject({ facts: [{ id: folder!.id, state: 'stale' }], review: { phase: 'stale', proposals: [] } });
    expect((await apply(1, ready.id, book!.id)).status).toBe(409);
    const restored = await branch(alt.revision, 0);
    expect((await apply(1, ready.id, book!.id)).status).toBe(200);
    expect((await apply(1, ready.id, book!.id)).status).toBe(409);

    const appended = await save({ revision: restored.revision, messages: [...restored.messages, ...tail] });
    await restartWithSceneWorker();
    seen.clear();
    await start();
    await waitFor(async () => (await status()).review?.phase === 'ready');
    expect([...seen]).toEqual([218, 219]);
    expect(reconciled.at(-1)).toEqual([...candidates, added]);

    const extended = await save({ revision: appended.revision, messages: [...appended.messages, ...later] });
    hold = true;
    seen.clear();
    await start();
    await waitFor(() => waiting);
    expect([...seen]).toEqual([220, 221]);
    const changed = await branch(extended.revision, 1);
    release.resolve();
    await waitFor(() => !db.query("SELECT 1 FROM worker_jobs WHERE job_trigger = 'memoryReview'").get());
    expect(await status()).toMatchObject({ revision: 2, facts: [
      { id: folder!.id, state: 'stale' }, { id: book!.id, state: 'active' },
    ], review: { phase: 'stale', proposals: [] } });
    expect(db.query('SELECT through_id FROM chat_memory_checkpoints').get()).toEqual({ through_id: 219 });
    hold = false;
    seen.clear();
    await start();
    await waitFor(async () => (await status()).review?.phase === 'ready');
    expect(seen.has(217)).toBe(true);
    expect(seen.has(221)).toBe(true);
    expect(seen.has(1)).toBe(false);
    expect(seen.has(219)).toBe(false);
    expect(reconciled.at(-1)).toEqual([candidates[0]!, alternate, added]);
    expect((await request(path, { method: 'DELETE', cookie, body: { revision: changed.revision } })).status).toBe(204);
    expect(db.query('SELECT * FROM chat_memories').all()).toEqual([]);
    expect(db.query('SELECT * FROM chat_memory_reviews').all()).toEqual([]);
    expect(db.query('SELECT * FROM chat_memory_checkpoints').all()).toEqual([]);
  } finally {
    release.resolve();
    mock.mockRestore();
  }
}, 25_000);

test('configures automatic memory reviews and preserves proposals until the player applies them', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('configured-memory-owner');
  const outsider = createTestSession('configured-memory-outsider');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'review-test-key', 'memory-model', 16_384);
  const activePreset = await saveGenerationPreset(cookie, 'openrouter', 'chat-test-key');
  const configure = () => request(workersPath, { method: 'POST', cookie, body: {
    type: 'memory', name: 'Канон', enabled: true, presetId, triggers: { beforeReply: true, afterReply: true, historyEdited: false },
  } });
  const configured = await configure();
  expect(configured.status).toBe(201);
  const { workers: [worker], activePresetId } = await configured.json() as WorkersState;
  expect(activePresetId).toBe(activePreset);
  expect(worker).toMatchObject({ type: 'memory', enabled: true, presetId, triggers: { beforeReply: false, afterReply: true, historyEdited: false } });
  expect(await (await configure()).json()).toMatchObject({ code: 'memory_worker_exists' });
  expect((await mutateWorker(outsider, worker!.id, worker!.revision, { enabled: false })).status).toBe(404);
  expect((await readWorkers(outsider)).workers).toEqual([]);

  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const save = async (saved: SavedChat, appended: ChatMessage[]) => {
    const response = await request(path, { method: 'PUT', cookie, body: { revision: saved.revision, messages: [...saved.messages, ...appended] } });
    expect(response.status).toBe(200);
    return response.json() as Promise<SavedChat>;
  };
  const review = async () => (await request(`${path}/memory`, { cookie })).json() as Promise<ChatMemory>;
  const ready = async (except?: string) => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const state = await review();
      if (state.review?.phase === 'ready' && state.review.id !== except) return state;
      await Bun.sleep(100);
    }
    throw new Error('Expected the configured memory worker to finish');
  };
  const fact = { text: 'У Иры ключ.', evidence: [{ messageId: 2, quote: 'У Иры ключ.' }] };
  const dialogues: number[][] = [];
  const mock = mockGeneration((_url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] };
    expect(body.model).toBe('memory-model');
    const input = JSON.parse(body.messages[1]!.content) as { dialogue?: ChatMessage[]; saved?: object[] };
    if (input.dialogue) {
      const ids = input.dialogue.map(({ id }) => id);
      dialogues.push(ids);
      return sceneCompletion({ facts: ids.includes(2) ? [fact] : [] });
    }
    return sceneCompletion({ proposals: input.saved?.length ? [] : [{ ...fact, op: 'add', targets: [] }] });
  });
  try {
    await restartWithSceneWorker();
    const first = await save(chat, [
      { id: 1, role: 'user', text: 'Где ключ?', time: 1 }, { id: 2, role: 'assistant', text: fact.text, time: 2 },
    ]);
    const initial = await ready();
    expect(initial.facts).toEqual([]);
    expect(initial.review?.proposals).toHaveLength(1);
    expect((await readWorkers(cookie)).workers[0]).toMatchObject({ lastCompletedAt: expect.any(Number),
      recentResults: [{ chatId: chat.id, proposed: 1 }] });
    expect(await (await request(`${path}/workers?details=1`, { cookie })).json()).toMatchObject({
      workers: [{ id: worker!.id, type: 'memory', phase: 'idle' }],
    });
    const second = await save(first, [
      { id: 3, role: 'user', text: 'Где теперь Ира?', time: 3 }, { id: 4, role: 'assistant', text: 'Ира на пристани.', time: 4 },
    ]);
    expect((await review()).review?.id).toBe(initial.review?.id);
    const applied = await request(`${path}/memory/apply`, { method: 'POST', cookie, body: {
      revision: initial.revision, reviewId: initial.review?.id, proposalIds: [initial.review?.proposals[0]?.id],
    } });
    expect(applied.status).toBe(200);
    const caughtUp = await ready(initial.review?.id);
    expect(caughtUp.facts.map(({ text }) => text)).toEqual([fact.text]);
    expect(dialogues).toEqual([[1, 2], [3, 4]]);

    const updated = await mutateWorker(cookie, worker!.id, worker!.revision, { enabled: false });
    expect(updated.status).toBe(200);
    const disabled = (await updated.json() as WorkersState).workers[0]!;
    await save(second, [
      { id: 5, role: 'user', text: 'Иду к Ире.', time: 5 }, { id: 6, role: 'assistant', text: 'Ира машет рукой.', time: 6 },
    ]);
    expect((await review()).review?.id).toBe(caughtUp.review?.id);
    expect((await request(`${path}/memory/review`, { method: 'POST', cookie })).status).toBe(202);
    const manual = await ready(caughtUp.review?.id);
    expect(dialogues).toEqual([[1, 2], [3, 4], [5, 6]]);
    expect((await mutateWorker(cookie, worker!.id, disabled.revision, {}, 'DELETE')).status).toBe(200);
    expect((await readWorkers(cookie)).workers).toEqual([]);
    expect(await review()).toEqual(manual);
    expect((await configure()).status).toBe(201);
    expect((await mutateWorker(cookie, worker!.id, disabled.revision, { enabled: false })).status).toBe(409);
  } finally {
    mock.mockRestore();
  }
}, 20_000);

test('resumes reconciliation from the next memory batch after restarting the worker', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('batched-memory-owner');
  await saveGenerationPreset(cookie, 'openai', 'batched-memory-key', 'gpt-4o', 1024);
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const quote = 'Хранитель ключей встречает путника у дальних ворот в полнолуние и обещает отдать печать по сигналу дозорного.';
  const facts = Array.from({ length: 8 }, (_, index) => ({
    text: `Событие ${index}. ${quote.repeat(3)}`, evidence: [{ messageId: 2, quote }],
  }));
  const seen: string[] = [];
  let extractionCount = 0;
  let reconciliationCount = 0;
  const mock = mockGeneration((_url, init) => {
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = JSON.parse(body.messages[1]!.content) as { dialogue?: object[]; candidates?: typeof facts };
    if (input.dialogue) {
      extractionCount++;
      return sceneCompletion({ facts });
    }
    reconciliationCount++;
    const candidates = input.candidates!;
    seen.push(...candidates.map(({ text }) => text));
    return sceneCompletion({ proposals: candidates.map((fact) => ({ ...fact, op: 'add', targets: [] })) });
  });
  try {
    expect((await request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages: [
      { id: 1, role: 'user', text: 'Что произошло?', time: 1 }, { id: 2, role: 'assistant', text: quote, time: 2 },
    ] } })).status).toBe(200);
    expect((await request(`${path}/memory/review`, { method: 'POST', cookie })).status).toBe(202);
    const cursor = db.query<{ cursor: number }, []>('SELECT proposal_cursor AS cursor FROM chat_memory_reviews');
    for (let attempt = 0; attempt < 300 && !cursor.get()?.cursor; attempt++) await Bun.sleep(20);
    expect(cursor.get()?.cursor).toBeGreaterThan(0);
    await restartWithSceneWorker();

    let result: ChatMemory | undefined;
    for (let attempt = 0; attempt < 200; attempt++) {
      result = await (await request(`${path}/memory`, { cookie })).json() as ChatMemory;
      if (result.review?.phase === 'ready') break;
      await Bun.sleep(30);
    }
    expect(result?.review?.phase).toBe('ready');
    expect(extractionCount).toBe(1);
    expect(reconciliationCount).toBeGreaterThan(1);
    expect(seen).toEqual(facts.map(({ text }) => text));
    expect(result?.review?.proposals.map(({ text }) => text)).toEqual(seen);
  } finally { mock.mockRestore(); }
}, 15_000);

test('automatically compacts both chat modes and retrieves the selected old reply from the saved history', async () => {
  const cookie = createTestSession('campaign-context-owner');
  await saveGenerationPreset(cookie, 'openai', 'campaign-context-key', 'gpt-4o', 4096);
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const save = async (revision: number, messages: ChatMessage[], change: Partial<ChatSnapshot> = {}) => {
    const response = await request(path, { method: 'PUT', cookie, body: { revision, messages, ...change } });
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };
  const select = async (revision: number, index: number) => {
    const response = await request(`${path}/reply-variant`, { method: 'PUT', cookie, body: { revision, replyId: 2, index } });
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };
  const prompt = async (revision: number) => {
    const response = await request(`${path}/reply-prompt`, { method: 'POST', cookie, body: { revision } });
    expect(response.status).toBe(200);
    return (await response.json() as ActiveChatInstruction).messages!;
  };
  const exchange: ChatMessage[] = [
    { id: 1, role: 'user', text: 'Кто отвечает за старый груз?', time: 1 },
    { id: 2, role: 'assistant', text: 'Груз 271 приняла Мира по записке с печатью.', time: 2 },
  ];
  const original = await save(created.revision, exchange);
  const alternate = await save(original.revision, [
    exchange[0]!, { ...exchange[1]!, text: 'Груз 271 приняла Лида по записке без печати.' },
  ], { replaceId: 2 });
  const selected = await select(alternate.revision, 0);
  const padding = Array.from({ length: 24 }, (_, position): ChatMessage => ({
    id: position + 3, role: position % 2 ? 'assistant' : 'user', time: position + 3,
    text: `Сцена ${position + 1}. ` + 'Морской ветер гонит волны вдоль каменной набережной. '.repeat(22),
  }));
  const latest: ChatMessage = { id: 27, role: 'user', text: 'Что мы знаем о грузе 271?', time: 27 };
  const saved = await save(selected.revision, [...selected.messages, ...padding, latest]);
  expect(await prompt(saved.revision)).toHaveLength(27);
  const configured = await request(workersPath, { method: 'POST', cookie, body: {
    type: 'memory', name: 'Память кампании', enabled: true, automaticContext: true,
  } });
  expect(configured.status).toBe(201);
  expect((await readWorkers(cookie)).workers[0]).toMatchObject({ automaticContext: true });

  const messages = await prompt(saved.revision);
  expect(messages.length).toBeLessThan(27);
  expect(messages[0]?.role).toBe('system');
  expect(JSON.stringify(messages[0])).toContain(exchange[1]!.text);
  expect(messages.at(-1)).toEqual({ role: 'user', content: latest.text });
  expect(messages.every((message) => message.role !== 'assistant' ||
    message.parts.every((part) => part.type !== 'text' || !part.text.includes('Груз 271')))).toBe(true);
  expect(db.query('SELECT COUNT(*) AS count FROM chat_context_sources').get()).toEqual({ count: 27 });

  let ordinaryRequests = 0;
  let gmRequests = 0;
  const mock = mockGeneration((_url, init) => {
    const body = JSON.parse(String(init?.body)) as { stream: boolean; messages: { role: string; content: string }[] };
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: latest.text });
    if (!body.stream) {
      ordinaryRequests++;
      const holder = ordinaryRequests === 1 ? 'Мира' : 'Лида';
      expect(body.messages.some(({ role, content }) => role === 'system' && content.includes(`Груз 271 приняла ${holder}`))).toBe(true);
      return Response.json({ choices: [{ message: { content: `Груз приняла ${holder}.` }, finish_reason: 'stop' }] });
    }
    gmRequests++;
    expect(body.messages.some(({ role, content }) => role === 'system' && content.includes('Груз 271 приняла Лида'))).toBe(true);
    expect(JSON.stringify(body.messages)).not.toContain('Груз 271 приняла Мира');
    return gmProviderStream('', [{ name: 'publishScene', arguments: { text: 'Вы сверяетесь с записью в журнале.' } }]);
  });
  try {
    const fromOriginal = await request(generatePath, { method: 'POST', cookie, body: { messages } });
    expect(fromOriginal.status, await fromOriginal.text()).toBe(200);
    const switched = await select(saved.revision, 1);
    const revised = await prompt(switched.revision);
    expect(JSON.stringify(revised)).toContain('Груз 271 приняла Лида');
    expect(JSON.stringify(revised)).not.toContain('Груз 271 приняла Мира');
    expect(db.query('SELECT COUNT(*) AS count FROM chat_context_sources').get()).toEqual({ count: 27 });
    const fromRevised = await request(generatePath, { method: 'POST', cookie, body: { messages: revised } });
    expect(fromRevised.status, await fromRevised.text()).toBe(200);
    const demoGm = await save(switched.revision, switched.messages, { gmMode: true });
    const reply = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: demoGm.revision } });
    expect(reply.status).toBe(200);
    expect(ordinaryRequests).toBe(2);
    expect(gmRequests).toBe(1);
    const published = await reply.json() as SavedChat;
    expect(published.messages).toHaveLength(28);
    expect(db.query('SELECT COUNT(*) AS count FROM chat_context_sources').get()).toEqual({ count: 28 });
    expect((await request(path, { method: 'DELETE', cookie, body: { revision: published.revision } })).status).toBe(204);
    expect(db.query("SELECT COUNT(*) AS count FROM chat_context_search WHERE chat_context_search MATCH 'груз'").get()).toEqual({ count: 0 });
  } finally {
    mock.mockRestore();
  }
});

test.each([['short', 0], ['long', 800]] as const)('preserves the world scenario and private GM notes with a %s opening', async (_length, repeats) => {
  const cookie = createTestSession('compact-world-owner');
  await saveGenerationPreset(cookie, 'openai', 'compact-world-key', 'gpt-4o', 4096);
  const marker = 'Башня Сапфир стоит на берегу древнего моря.';
  const scenario = marker + ' К волнам спускаются по старым ступеням.'.repeat(repeats);
  const secret = 'Тайная печать открывает врата ночью.';
  const realm = await (await request('/realms', { method: 'POST', cookie, body: {
    specVersion: '0.1.0', id: 'compact-world', title: 'Гавань', base: 'Старый город.',
    starts: [{ id: 'arrival', title: 'Прибытие', scenario }],
  } })).json() as SavedRealm;
  const chat = await (await request('/chats', { method: 'POST', cookie, body: { realmId: realm.id } })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const save = async (before: SavedChat, messages: ChatMessage[], gmMode?: boolean) => {
    const response = await request(path, { method: 'PUT', cookie, body: { revision: before.revision, messages, gmMode } });
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };
  const player: ChatMessage = { id: 2, role: 'user', text: 'Я вхожу во двор.', time: 2 };
  const ready = await save(chat, [...chat.messages, player], true);
  const sent: { role: string; content: string }[][] = [];
  const upstream = mockGeneration((_url, init) => {
    sent.push(JSON.parse(String(init?.body)).messages);
    return gmProviderStream('', [{ name: 'publishScene', arguments: { text: 'Видимая сцена.', notes: secret } }]);
  });
  try {
    const first = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: ready.revision } });
    expect(first.status).toBe(200);
    expect(sent[0]!.filter(({ content }) => content.includes(scenario))).toHaveLength(1);
    expect(sent[0]!.some(({ role, content }) => role === 'assistant' && content === scenario)).toBe(true);
    const withNotes = await first.json() as SavedChat;
    const padding = Array.from({ length: 24 }, (_, i): ChatMessage => ({
      id: i + 4, role: i % 2 ? 'user' : 'assistant', time: i + 4,
      text: 'Морской ветер гонит волны вдоль каменной набережной. '.repeat(22),
    }));
    const next = await save(withNotes, [...withNotes.messages, ...padding]);
    expect((await request(workersPath, { method: 'POST', cookie, body: {
      type: 'memory', name: 'Память', enabled: true, automaticContext: true,
    } })).status).toBe(201);
    const second = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: next.revision } });
    expect(second.status).toBe(200);
    expect(sent[1]!.filter(({ content }) => content.includes(marker))).toEqual([{ role: 'system', content: expect.stringContaining(marker) }]);
    if (repeats) expect(JSON.stringify(sent[1])).not.toContain(scenario);
    expect(sent[1]!.some(({ role, content }) => role === 'system' && content.includes(secret))).toBe(true);
    const published = await second.json() as SavedChat;
    expect(JSON.stringify(published)).not.toContain(secret);

    const ordinary = await save(published, [...published.messages, { id: 29, role: 'user', text: 'Что дальше?', time: 29 }], false);
    const prompt = await request(`${path}/reply-prompt`, { method: 'POST', cookie, body: { revision: ordinary.revision } });
    expect(prompt.status).toBe(200);
    const publicPrompt = await prompt.text();
    expect(publicPrompt).toContain(marker);
    expect(publicPrompt).not.toContain(secret);
  } finally { upstream.mockRestore(); }
});

test('includes a public scene snapshot in the next GM request and persists the exact state in its log', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('scene-gm');
  await saveGenerationPreset(cookie, 'openai', 'scene-gm-key');
  await updateSceneWorker(cookie, { enabled: true });
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const player = { id: 1, role: 'user', text: 'Я иду к причалу.', time: 1 } as const;
  const saved = await (await request(path, { method: 'PUT', cookie, body: { revision: created.revision, messages: [player], gmMode: true } })).json() as SavedChat;
  const secret = 'Ира тайно охраняет тоннель.';
  let gmCalls = 0;
  const mock = mockGeneration((_url, init) => {
    const { messages, stream } = JSON.parse(String(init?.body)) as { messages: { content: string }[]; stream: boolean };
    if (!stream) {
      expect(JSON.stringify(messages)).not.toContain(secret);
      return sceneCompletion();
    }
    if (++gmCalls === 2) expect(messages.some(({ content }) => content.includes(JSON.stringify(harborScene)))).toBe(true);
    return gmProviderStream('', [{ name: 'publishScene', arguments: { text: harborScene.situation, notes: secret } }]);
  });
  try {
    const first = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: saved.revision } });
    expect(first.status).toBe(200);
    const { messages, revision } = await first.json() as SavedChat;
    const prompt = async () => (await request(`/settings/instructions/active?chat=${created.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
    await waitForScene(prompt, 'Гавань');
    const followUp = { id: 3, role: 'user', text: 'Подхожу к Ире.', time: 3 };
    const next = await (await request(path, { method: 'PUT', cookie, body: { revision, messages: [...messages, followUp] } })).json() as SavedChat;
    const second = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: next.revision } });
    expect(second.status).toBe(200);
    const published = await second.json() as SavedChat;
    const applied = published.activity?.find(({ promptId }) => promptId === 3)?.entries.find(({ kind }) => kind === 'scene');
    expect(applied).toMatchObject({ name: workerName, details: { workerId: (await firstWorker(cookie)).id, throughMessageId: 2, state: harborScene } });
  } finally {
    mock.mockRestore();
  }
});

test('manages scene workers per account, retries with the selected preset, and cancels running work when disabled', async () => {
  await restartWithSceneWorker();
  const owner = createTestSession('workers-owner');
  const other = createTestSession('workers-other');
  expect((await request(workersPath)).status).toBe(401);
  expect((await readWorkers(owner)).workers).toEqual([]);
  await updateSceneWorker(owner, { enabled: true });
  const { id } = await firstWorker(owner);
  const created = await (await request('/chats', { method: 'POST', cookie: owner })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const chatWorkers = async (details = false) => {
    const response = await request(`${path}/workers${details ? '?details=1' : ''}`, { cookie: owner });
    expect(response.status).toBe(200);
    return response.json() as Promise<ChatWorkersStatus>;
  };
  expect((await request(`${path}/workers?details=1`, { cookie: other })).status).toBe(404);
  expect(await chatWorkers()).toEqual({ workers: [{ id, name: workerName, type: 'scene', phase: 'idle', error: null }] });
  expect((await chatWorkers(true)).workers[0]).toMatchObject({ snapshot: null });
  const save = async (revision: number, messages: ChatMessage[]) => {
    const response = await request(path, { method: 'PUT', cookie: owner, body: { revision, messages } });
    expect(response.status).toBe(200);
    return response.json() as Promise<SavedChat>;
  };
  const prompt = async () => (await request(`/settings/instructions/active?chat=${created.id}`, { cookie: owner })).json() as Promise<ActiveChatInstruction>;
  const saved = await save(created.revision, [
    { id: 1, role: 'user', text: 'Ищу Иру.', time: 1 }, { id: 2, role: 'assistant', text: harborScene.situation, time: 2 },
  ]);
  for (let attempt = 0; attempt < 40 && !(await firstWorker(owner)).failed; attempt++) await Bun.sleep(50);
  expect(await firstWorker(owner)).toMatchObject({ failed: 1, lastError: 'missing_preset' });
  expect((await chatWorkers(true)).workers[0]).toEqual({ id, name: workerName, type: 'scene', phase: 'failed', error: 'missing_preset', snapshot: null });
  expect((await readWorkers(other)).workers).toEqual([]);
  const presetId = await saveGenerationPreset(owner, 'openai', 'fixture-worker-key', 'scene-model');
  const activePresetId = await saveGenerationPreset(owner, 'openrouter', 'fixture-chat-key', 'chat-model');
  expect((await createWorker(other, { presetId })).status).toBe(404);
  expect(await updateSceneWorker(owner, { presetId })).toMatchObject({ workers: [{ enabled: true, presetId }], activePresetId });

  let calls = 0;
  const started = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  const mock = mockGeneration(async (_url, init) => {
    expect(JSON.parse(String(init?.body)).model).toBe('scene-model');
    if (++calls > 1) {
      started.resolve();
      const signal = init?.signal;
      await new Promise<never>((_resolve, reject) => signal?.addEventListener('abort', () => {
        canceled.resolve();
        reject(signal.reason);
      }, { once: true }));
    }
    return sceneCompletion();
  });
  try {
    const retried = await request(`${workersPath}/${id}/retry`, { method: 'POST', cookie: owner });
    expect(retried.status).toBe(200);
    expect((await retried.json() as WorkersState).workers[0]).toMatchObject({ queued: 1, failed: 0 });
    await waitForScene(prompt, 'Гавань');
    expect((await firstWorker(owner)).lastCompletedAt).toBeNumber();
    expect((await firstWorker(owner)).recentResults).toMatchObject([{ chatId: created.id, state: harborScene }]);
    expect((await chatWorkers(true)).workers[0]).toEqual({ id, name: workerName, type: 'scene', phase: 'idle', error: null,
      snapshot: { workerId: id, workerName, createdAt: expect.any(Number), throughMessageId: 2, state: harborScene } });
    expect((await readWorkers(other)).workers).toEqual([]);
    await save(saved.revision, [...saved.messages, { id: 3, role: 'user', text: 'Спрашиваю про ключ.', time: 3 },
      { id: 4, role: 'assistant', text: 'Ира показывает на лодку.', time: 4 }]);
    await Promise.race([started.promise, Bun.sleep(2000).then(() => { throw new Error('The new job did not start'); })]);
    expect((await firstWorker(owner)).running).toBe(1);
    expect((await chatWorkers()).workers[0]?.phase).toBe('running');
    expect((await updateSceneWorker(owner, { enabled: false })).workers[0]!).toMatchObject({ enabled: false, queued: 0, running: 0, failed: 0 });
    expect(await chatWorkers(true)).toEqual({ workers: [] });
    await Promise.race([canceled.promise, Bun.sleep(2000).then(() => { throw new Error('The running job was not canceled'); })]);
    expect((await prompt()).scenes).toBeUndefined();
    await restartWithSceneWorker();
    expect(await firstWorker(owner)).toMatchObject({ enabled: false, presetId, lastCompletedAt: expect.any(Number) });
    await updateSceneWorker(owner, { enabled: true });
    expect((await prompt()).scenes?.[0]).toMatchObject({ state: harborScene, throughMessageId: 2 });
  } finally {
    mock.mockRestore();
  }
}, 10_000);

test('tracks only custom fields in custom mode and keeps the instruction when switching to standard mode', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('scene-instruction-owner');
  await saveGenerationPreset(cookie, 'openai', 'scene-instruction-key');
  await updateSceneWorker(cookie, { enabled: true });
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const prompt = async () => (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
  const messages: ChatMessage[] = [
    { id: 1, role: 'user', text: 'Кто нашёл ключ?', time: 1 }, { id: 2, role: 'assistant', text: 'Ира ждёт у причала с ключом.', time: 2 },
  ];
  const instruction = 'Отслеживай key_holder и promise_fulfilled.';
  const tracked = { key_holder: 'Ира', promise_fulfilled: null };
  let workerCalls = 0;
  const mock = mockGeneration((_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    if (++workerCalls === 1) {
      expect(messages[0]?.content).not.toContain(instruction);
      return sceneCompletion();
    }
    expect(messages[0]?.content).toContain(instruction);
    expect(messages[0]?.content).not.toContain('openThreads');
    expect(JSON.parse(messages[1]!.content)).toMatchObject({ previous: null,
      dialogue: [{ role: 'user' }, { role: 'assistant' }, { role: 'user' }, { role: 'assistant' }] });
    return sceneCompletion(tracked);
  });
  try {
    const first = await request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages } });
    expect(first.status).toBe(200);
    const saved = await first.json() as SavedChat;
    expect((await waitForScene(prompt, 'Гавань')).state).toEqual(harborScene);
    expect((await updateFirstWorker(cookie, { instruction: 'a'.repeat(sceneWorkerInstructionLimit + 1) })).status).toBe(400);
    expect((await updateFirstWorker(cookie, { mode: 'custom' })).status).toBe(400);
    expect((await updateSceneWorker(cookie, { mode: 'custom', instruction: `  ${instruction}\n` })).workers[0]!)
      .toMatchObject({ mode: 'custom', instruction, lastCompletedAt: null });
    expect((await prompt()).scenes).toBeUndefined();
    const next = await request(path, { method: 'PUT', cookie, body: { revision: saved.revision, messages: [
      ...saved.messages, { id: 3, role: 'user', text: 'Я подхожу к Ире.', time: 3 },
      { id: 4, role: 'assistant', text: 'Ира показывает ключ.', time: 4 },
    ] } });
    expect(next.status).toBe(200);
    expect(await waitForScene(prompt, (state) => 'fields' in state)).toMatchObject({ throughMessageId: 4, state: { fields: tracked } });
    expect((await firstWorker(cookie)).recentResults[0]?.state).toEqual({ fields: tracked });
    await restartWithSceneWorker();
    expect(await firstWorker(cookie)).toMatchObject({ mode: 'custom', instruction });
    expect((await updateSceneWorker(cookie, { mode: 'standard' })).workers[0]!).toMatchObject({ mode: 'standard', instruction });
    expect((await prompt()).scenes?.[0]).toMatchObject({ throughMessageId: 2, state: harborScene });
    await updateSceneWorker(cookie, { mode: 'custom' });
    expect((await prompt()).scenes?.[0]).toMatchObject({ throughMessageId: 4, state: { fields: tracked } });
  } finally {
    mock.mockRestore();
  }
}, 10_000);

test.each([false, true])('uses a before-reply scene snapshot when GM mode is %s without running the preview', async (gmMode) => {
  await restartWithSceneWorker();
  const cookie = createTestSession('scene-before-owner');
  await saveGenerationPreset(cookie, 'openai', 'scene-before-key');
  expect((await updateSceneWorker(cookie, { enabled: true, triggers: { beforeReply: true, afterReply: false } })).workers[0]!.triggers)
    .toEqual({ ...defaultSceneWorkerTriggers, beforeReply: true, afterReply: false });
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const player = { id: 1, role: 'user', text: 'Я попробую забрать ключ.', time: 1 } as const;
  const saved = await (await request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages: [player], gmMode } })).json() as SavedChat;
  const jobRuns: string[] = [];
  const mock = mockGeneration((_url, init) => {
    const { messages, stream } = JSON.parse(String(init?.body)) as { messages: { content: string }[]; stream: boolean };
    if (stream) {
      jobRuns.push('gm');
      expect(messages.some(({ content }) => content.includes(JSON.stringify(harborScene)))).toBe(true);
      return gmProviderStream('', [{ name: 'publishScene', arguments: { text: 'Ира ждёт.' } }]);
    }
    jobRuns.push('scene');
    expect(messages[0]?.content).toContain('Treat intentions and proposed actions as pending.');
    expect(JSON.parse(messages[1]!.content).dialogue).toEqual([{ role: 'user', text: player.text }]);
    return sceneCompletion();
  });
  try {
    const preview = await request(`/settings/instructions/active?chat=${chat.id}`, { cookie });
    expect((await preview.json() as ActiveChatInstruction).scenes).toBeUndefined();
    expect(await firstWorker(cookie)).toMatchObject({ queued: 0, running: 0 });
    const response = await request(`${path}/${gmMode ? 'gm-reply' : 'reply-prompt'}`, { method: 'POST', cookie, body: { revision: saved.revision } });
    expect(response.status).toBe(200);
    if (gmMode) {
      const result = await response.json() as SavedChat;
      expect(result.activity?.[0]?.entries.find(({ kind }) => kind === 'scene')?.details).toMatchObject({ throughMessageId: 1, state: harborScene });
    } else {
      expect((await response.json() as ActiveChatInstruction).scenes?.[0]).toMatchObject({ throughMessageId: 1, state: harborScene });
      expect((await request(path, { method: 'PUT', cookie, body: { revision: saved.revision, messages: [player,
        { id: 2, role: 'assistant', text: 'Ира ждёт.', time: 2 },
      ] } })).status).toBe(200);
    }
    expect(await firstWorker(cookie)).toMatchObject({ queued: 0, running: 0 });
    expect(jobRuns).toEqual(gmMode ? ['scene', 'gm'] : ['scene']);
  } finally {
    mock.mockRestore();
  }
});

test('applies regeneration, variant selection, and history editing triggers independently', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('scene-trigger-owner');
  await saveGenerationPreset(cookie, 'openai', 'scene-trigger-key');
  await updateSceneWorker(cookie, { enabled: true, triggers: { regenerate: false, variantChanged: false, historyEdited: false } });
  expect((await updateFirstWorker(cookie, { triggers: { regenerate: 'invalid' } })).status).toBe(400);
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const player = { id: 1, role: 'user', text: 'Где Ира?', time: 1 } as const;
  const original = { id: 2, role: 'assistant', text: 'У причала.', time: 2 } as const;
  const variant = { ...original, text: 'На башне.', time: 3 };
  const save = async (revision: number, reply: ChatMessage, replaceId?: number) => {
    const response = await request(path, { method: 'PUT', cookie, body: { revision, messages: [player, reply], replaceId } });
    expect(response.status).toBe(200);
    return response.json() as Promise<SavedChat>;
  };
  const select = async (revision: number, index: number) => {
    const response = await request(`${path}/reply-variant`, { method: 'PUT', cookie, body: { revision, replyId: 2, index } });
    expect(response.status).toBe(200);
    return response.json() as Promise<SavedChat>;
  };
  const prompt = async () => (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
  const calls: { text: string; awaitingReply: boolean }[] = [];
  const mock = mockGeneration((_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const location = JSON.parse(messages[1]!.content).dialogue.at(-1).text as string;
    calls.push({ text: location, awaitingReply: messages[0]!.content.includes('no assistant reply yet') });
    return sceneCompletion({ ...harborScene, location });
  });
  try {
    const first = await save(chat.revision, original);
    await waitForScene(prompt, original.text);
    const regenerated = await save(first.revision, variant, 2);
    expect(await firstWorker(cookie)).toMatchObject({ queued: 0, running: 0 });
    expect((await prompt()).scenes).toBeUndefined();
    const restored = await select(regenerated.revision, 0);
    await updateSceneWorker(cookie, { triggers: { variantChanged: true } });
    const switched = await select(restored.revision, 1);
    await waitForScene(prompt, variant.text);
    const edited = await save(switched.revision, { ...variant, text: 'В саду.', edited: true });
    expect((await prompt()).scenes).toBeUndefined();
    expect(await firstWorker(cookie)).toMatchObject({ queued: 0, running: 0 });
    await updateSceneWorker(cookie, { triggers: { historyEdited: true } });
    const updated = await save(edited.revision, { ...variant, text: 'В архиве.', edited: true });
    await waitForScene(prompt, 'В архиве.');
    const pending = { id: 3, role: 'user', text: 'Подхожу к двери.', time: 4 } satisfies ChatMessage;
    const updateHistory = async (revision: number, messages: ChatMessage[]) => {
      const response = await request(path, { method: 'PUT', cookie, body: { revision, messages } });
      expect(response.status).toBe(200);
      return response.json() as Promise<SavedChat>;
    };
    const appended = await updateHistory(updated.revision, [...updated.messages, pending]);
    expect(await firstWorker(cookie)).toMatchObject({ queued: 0, running: 0 });
    const revised = { ...pending, text: 'Пробую открыть дверь.', edited: true };
    const pendingEdit = await updateHistory(appended.revision, [...updated.messages, revised]);
    expect(await waitForScene(prompt, revised.text)).toMatchObject({ throughMessageId: 3 });
    await updateHistory(pendingEdit.revision, [player]);
    expect(await waitForScene(prompt, player.text)).toMatchObject({ throughMessageId: 1 });
    expect(calls).toEqual([
      { text: original.text, awaitingReply: false },
      { text: variant.text, awaitingReply: false },
      { text: 'В архиве.', awaitingReply: false },
      { text: revised.text, awaitingReply: true },
      { text: player.text, awaitingReply: true },
    ]);
  } finally {
    mock.mockRestore();
  }
}, 10_000);

test('keeps legacy trigger behavior and runs regeneration separately from new replies', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('worker-regeneration-owner');
  await saveGenerationPreset(cookie, 'openai', 'worker-regeneration-key');
  await updateSceneWorker(cookie, { enabled: true });
  const worker = await firstWorker(cookie);
  db.query('UPDATE workers SET triggers_json = ? WHERE id = ?').run(
    JSON.stringify({ beforeReply: true, afterReply: false, regenerate: true, variantChanged: false }), worker.id);
  expect((await firstWorker(cookie)).triggers).toEqual({
    beforeReply: true, afterReply: false, beforeRegenerate: true, afterRegenerate: false, variantChanged: false, historyEdited: true,
  });
  expect((await updateFirstWorker(cookie, { triggers: { regenerate: true, beforeRegenerate: false } })).status).toBe(400);
  expect((await updateSceneWorker(cookie, {
    triggers: { beforeReply: false, afterRegenerate: true, historyEdited: false },
  })).workers[0]?.triggers).toEqual({
    beforeReply: false, afterReply: false, beforeRegenerate: true, afterRegenerate: true, variantChanged: false, historyEdited: false,
  });

  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const player = { id: 1, role: 'user', text: 'Ищу Иру.', time: 1 } satisfies ChatMessage;
  const original = { id: 2, role: 'assistant', text: 'Ира ждёт у причала.', time: 2 } satisfies ChatMessage;
  const variant = { ...original, text: 'Ира ждёт на башне.', time: 3 };
  const save = async (revision: number, messages: ChatMessage[], replaceId?: number) => {
    const response = await request(path, { method: 'PUT', cookie, body: { revision, messages, replaceId } });
    expect(response.status).toBe(200);
    return response.json() as Promise<SavedChat>;
  };
  const prompt = async (revision: number, replaceId?: number) => {
    const response = await request(`${path}/reply-prompt`, { method: 'POST', cookie, body: { revision, replaceId } });
    expect(response.status).toBe(200);
    return response.json() as Promise<ActiveChatInstruction>;
  };
  const called: string[] = [];
  const mock = mockGeneration((_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const text = JSON.parse(messages[1]!.content).dialogue.at(-1).text as string;
    called.push(text);
    return sceneCompletion({ ...harborScene, location: text });
  });
  try {
    const pending = await save(chat.revision, [player]);
    expect((await prompt(pending.revision)).scenes).toBeUndefined();
    const replied = await save(pending.revision, [player, original]);
    expect(await firstWorker(cookie)).toMatchObject({ queued: 0, running: 0 });
    expect(called).toEqual([]);
    expect((await prompt(replied.revision, original.id)).scenes?.[0]).toMatchObject({ throughMessageId: player.id });
    await save(replied.revision, [player, variant], original.id);
    const preview = async () => (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
    expect(await waitForScene(preview, variant.text)).toMatchObject({ throughMessageId: variant.id });
    expect(called).toEqual([player.text, variant.text]);
  } finally {
    mock.mockRestore();
  }
}, 10_000);

test('continues the reply when the before-worker wait expires and lets the queued snapshot finish', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('scene-wait-owner');
  await saveGenerationPreset(cookie, 'openai', 'scene-wait-key');
  await updateSceneWorker(cookie, { enabled: true, triggers: { beforeReply: true } });
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const saved = await (await request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages: [
    { id: 1, role: 'user', text: 'Ищу Иру.', time: 1 },
  ] } })).json() as SavedChat;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const mock = mockGeneration(async () => { started.resolve(); await release.promise; return sceneCompletion(); });
  const budget = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const clock = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === sceneWorkerBeforeWaitSeconds * 1000 ? budget.signal : timeout(ms));
  try {
    const pending = request(`${path}/reply-prompt`, { method: 'POST', cookie, body: { revision: saved.revision } });
    await Promise.race([started.promise, Bun.sleep(2000).then(() => { throw new Error('The before-reply task did not start'); })]);
    budget.abort();
    const response = await pending;
    expect(response.status).toBe(200);
    expect((await response.json() as ActiveChatInstruction).scenes).toBeUndefined();
    release.resolve();
    const prompt = async () => (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
    expect(await waitForScene(prompt, 'Гавань')).toMatchObject({ throughMessageId: 1, state: harborScene });
  } finally {
    release.resolve();
    clock.mockRestore();
    mock.mockRestore();
  }
});

test('runs three independent workers within one before-reply budget and isolates edits and deletion', async () => {
  await restartWithSceneWorker();
  const cookie = createTestSession('worker-library-owner');
  const other = createTestSession('worker-library-other');
  const nameAndFields = [
    { name: 'Инвентарь', key: 'inventory' },
    { name: 'Обещания', key: 'promises' },
    { name: 'Отношения', key: 'relationships' },
  ];
  await saveGenerationPreset(cookie, 'openai', 'worker-library-key');
  for (const { name, key } of nameAndFields) {
    const response = await createWorker(cookie, {
      name, enabled: true, mode: 'custom', instruction: `Track only ${key}.`,
      triggers: { beforeReply: true, afterReply: key === 'inventory' },
    });
    expect(response.status).toBe(201);
  }
  const { workers } = await readWorkers(cookie);
  expect(new Set(workers.map(({ id }) => id)).size).toBe(3);
  const [inventory, promises, relationships] = workers as [typeof workers[number], typeof workers[number], typeof workers[number]];
  expect((await mutateWorker(other, promises.id, promises.revision, { name: 'Чужой' })).status).toBe(404);
  expect((await mutateWorker(cookie, promises.id, promises.revision + 1, { name: 'Старая версия' })).status).toBe(409);
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const player = { id: 1, role: 'user', text: 'Проверяю снаряжение.', time: 1 };
  const saved = await (await request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages: [player] } })).json() as SavedChat;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const runs: string[] = [];
  const mock = mockGeneration(async (_url, init) => {
    const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const worker = nameAndFields.find(({ key }) => messages[0]!.content.includes(`Track only ${key}.`));
    if (!worker) throw new Error('Expected an independent worker instruction');
    runs.push(worker.key);
    if (runs.length === 3) started.resolve();
    if (worker.key === 'relationships') await release.promise;
    return sceneCompletion({ [worker.key]: worker.name });
  });
  let waits = 0;
  const budget = new AbortController();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const clock = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms !== sceneWorkerBeforeWaitSeconds * 1000) return timeout(ms);
    waits++;
    return budget.signal;
  });
  const preview = async () => (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
  try {
    const pending = request(`${path}/reply-prompt`, { method: 'POST', cookie, body: { revision: saved.revision } });
    await Promise.race([started.promise, Bun.sleep(2000).then(() => { throw new Error('Three workers did not run concurrently'); })]);
    await waitForScene(preview, (state) => sceneSnapshotData(state).promises === 'Обещания');
    budget.abort();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(waits).toBe(1);
    expect((await response.json() as ActiveChatInstruction).scenes).toEqual(nameAndFields.slice(0, 2).map(({ name, key }, index) => ({
      workerId: workers[index]!.id, workerName: name, state: { fields: { [key]: name } }, throughMessageId: 1,
    })));
    release.resolve();
    await waitForScene(preview, (state) => sceneSnapshotData(state).relationships === 'Отношения');
    const details = await request(`${path}/workers?details=1`, { cookie });
    expect(await details.json()).toMatchObject({ workers: nameAndFields.map(({ name, key }, index) => ({
      id: workers[index]!.id, name, type: 'scene', phase: 'idle', snapshot: { state: { fields: { [key]: name } } },
    })) });

    const after = await request(path, { method: 'PUT', cookie, body: { revision: saved.revision, messages: [
      player, { id: 2, role: 'assistant', text: 'В сумке ключ.', time: 2 },
    ] } });
    expect(after.status).toBe(200);
    for (let attempt = 0; attempt < 40 && (await preview()).scenes?.[0]?.throughMessageId !== 2; attempt++) await Bun.sleep(50);
    expect((await preview()).scenes?.map(({ throughMessageId }) => throughMessageId)).toEqual([2, 1, 1]);
    expect(runs.slice(3)).toEqual(['inventory']);

    expect((await mutateWorker(cookie, inventory.id, inventory.revision, { enabled: false })).status).toBe(200);
    expect((await mutateWorker(cookie, promises.id, promises.revision, { name: 'Договорённости' })).status).toBe(200);
    expect((await mutateWorker(cookie, relationships.id, relationships.revision, {}, 'DELETE')).status).toBe(200);
    expect((await preview()).scenes).toEqual([{
      workerId: promises.id, workerName: 'Договорённости', throughMessageId: 1, state: { fields: { promises: 'Обещания' } },
    }]);
    expect((await readWorkers(cookie)).workers.map(({ name, enabled }) => ({ name, enabled }))).toEqual([
      { name: 'Инвентарь', enabled: false }, { name: 'Договорённости', enabled: true },
    ]);
    expect(db.query('SELECT count(*) AS count FROM worker_results WHERE worker_id = ?').get(relationships.id)).toEqual({ count: 0 });
  } finally {
    budget.abort();
    release.resolve();
    clock.mockRestore();
    mock.mockRestore();
  }
}, 10_000);

test('counts the rendered chat draft with OpenRouter and falls back for a custom model alias', async () => {
  const cookie = createTestSession('token-count-owner');
  await saveGenerationPreset(cookie, 'openrouter', 'token-count-key', 'qwen/count-fixture');
  const preset = (name: string, tokenizerRepo?: string) => request(`${connectionPath}/presets`, { method: 'POST', cookie, body: {
    name, provider: 'custom', keyId: null,
    settings: { ...defaultConnectionSettings, model: 'default', baseUrl: 'https://8.8.8.8/v1', tokenizerRepo },
  } });
  const instruction = await request('/settings/instructions/presets', {
    method: 'POST', cookie, body: { name: 'Token count', text: 'Правило' },
  });
  expect(instruction.status).toBe(201);
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const chatPath = `/chats/${created.id}`;
  const saved = await (await request(chatPath, { method: 'PUT', cookie, body: {
    revision: created.revision, messages: [{ id: 1, role: 'user', text: 'Раньше', time: 1 }, { id: 2, role: 'assistant', text: 'Ответ', time: 2 }],
  } })).json() as SavedChat;
  const body = { revision: saved.revision, draft: '{{ "Открываю дверь" }}' };
  const count = (data = body) => request(`${chatPath}/token-count`, { method: 'POST', cookie, body: data });
  const downloads: string[] = [];
  let native = false;
  const mock = mockGeneration((url, init) => {
    if (url.host === 'openrouter.ai') {
      if (url.pathname === '/api/v1/chat/completions') return Response.json({
        choices: [{ message: { role: 'assistant', content: 'Ответ' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 37, completion_tokens: 2 },
      });
      expect(url.pathname).toBe('/api/v1/models');
      return Response.json({ data: [{ id: 'qwen/count-fixture', hugging_face_id: 'Qwen/Count-Fixture' }] });
    }
    if (url.host === 'huggingface.co') {
      expect(init?.body).toBeUndefined();
      const file = url.pathname.split('/').at(-1)!;
      downloads.push(file);
      if (file === 'tokenizer_config.json') return Response.json({
        chat_template: '{% for item in messages %}{{ item.role }} {{ item.content }} {% endfor %}assistant',
      });
      return Response.json({
        added_tokens: [], decoder: null, normalizer: null, post_processor: null,
        pre_tokenizer: { type: 'WhitespaceSplit' },
        model: { type: 'WordLevel', unk_token: '[UNK]', vocab: { '[UNK]': 0, user: 1, system: 2, assistant: 3 } },
      });
    }
    expect(url.href).toBe('https://8.8.8.8/tokenize');
    const { model, messages } = JSON.parse(String(init?.body));
    expect(model).toBe('default');
    expect(messages[0]).toEqual({ role: 'system', content: 'Правило' });
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'Открываю дверь' });
    return native ? Response.json({ count: 45, max_model_len: 8192 }) : new Response(null, { status: 404 });
  });
  try {
    expect((await count({ ...body, revision: created.revision })).status).toBe(409);
    expect(await (await count()).json()).toEqual({ kind: 'estimate', inputTokens: 10, draftTokens: 2, contextTokens: 12 });
    expect(await (await request('/llm/text-tokens', { method: 'POST', cookie, body: { text: 'Открываю дверь' } })).json())
      .toEqual({ source: 'model', tokens: 2 });
    const generated = await request('/llm/generate', { method: 'POST', cookie, body: {
      inputTokenBreakdown: true,
      messages: [{ role: 'system', content: 'Правило' }, { role: 'user', content: 'Раньше' },
        { role: 'assistant', parts: [{ type: 'text', text: 'Ответ' }] }, { role: 'user', content: 'Открываю дверь' }],
    } });
    expect(generated.status).toBe(200);
    expect(await generated.json()).toMatchObject({
      usage: { inputTokens: 37 },
      inputBreakdown: { instructionTokens: 1, userMessageTokens: 2, userHistoryTokens: 3 },
    });
    expect((await preset('Invalid', 'https://example.com/model')).status).toBe(400);
    expect((await preset('Custom', 'Qwen/Count-Fixture')).status).toBe(201);
    expect(await (await count()).json()).toEqual({ kind: 'estimate', inputTokens: 10, draftTokens: 2 });
    expect(downloads.sort()).toEqual(['tokenizer.json', 'tokenizer_config.json']);
    native = true;
    expect(await (await count()).json()).toEqual({ kind: 'provider', inputTokens: 45, contextTokens: 8192 });
    native = false;
    expect((await preset('Unknown model')).status).toBe(201);
    expect(await (await count()).json()).toEqual({ kind: 'unavailable' });
    const after = await (await request(chatPath, { cookie })).json() as SavedChat;
    expect(after.messages).toEqual(saved.messages);
    expect(after.revision).toBe(saved.revision);
    expect((await request(chatPath, { method: 'PUT', cookie, body: {
      revision: saved.revision, messages: saved.messages, activity: { promptId: 1, entries: [
        { id: '0', kind: 'instruction', time: 1, status: 'completed', details: { systemOnly: true, instruction: 'Правило' } },
        { id: '1', kind: 'model', time: 2, status: 'completed', details: {
          request: { input: 'Раньше' }, response: { model: 'qwen/count-fixture', provider: 'openrouter' },
        } },
      ] },
    } })).status).toBe(200);
    expect(await (await request(`${chatPath}/token-log?revision=${saved.revision + 1}`, { cookie })).json()).toEqual({
      '1:1': { instructionTokens: 1, userMessageTokens: 1 },
    });
  } finally {
    mock.mockRestore();
  }
});

test('estimates editor text locally with the selected or subagent tokenizer and a general fallback', async () => {
  const cookie = createTestSession('editor-token-owner');
  const path = '/llm/text-tokens';
  const text = 'Добро пожаловать в Остров.';
  const count = async (body: object = { text }) => {
    const response = await request(path, { method: 'POST', cookie, body });
    expect(response.status).toBe(200);
    return response.json();
  };
  expect((await request(path, { method: 'POST', body: { text } })).status).toBe(401);
  expect((await request(path, { method: 'POST', cookie, body: { text, target: 'other' } })).status).toBe(400);
  expect(await count()).toEqual({ source: 'general', tokens: 8 });
  expect(await count({ text: '' })).toEqual({ source: 'general', tokens: 0 });

  const presetId = await saveGenerationPreset(cookie, 'openrouter', 'editor-agent-key', 'openai/gpt-4');
  await saveGenerationPreset(cookie, 'openai', 'editor-main-key', 'gpt-5.4');
  expect((await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } })).status).toBe(200);
  const upstream = mockGeneration(() => { throw new Error('Editor text must be counted locally'); });
  try {
    expect(await count()).toEqual({ source: 'model', tokens: 8 });
    expect(await count({ text, target: 'subagent' })).toEqual({ source: 'model', tokens: 14 });
    expect(await count({ text: `A${'😀'.repeat(4500)}` })).toEqual({ source: 'model', tokens: 4501 });
  } finally {
    upstream.mockRestore();
  }
});

test.each(['anthropic', 'gemini'] as const)('counts the next request with the native %s API', async (provider) => {
  const account = `token-count-${provider}`;
  const cookie = createTestSession(account);
  const model = provider === 'anthropic' ? 'claude-sonnet-5-5' : 'gemini-4-neon';
  await saveGenerationPreset(cookie, provider, 'native-count-key', model);
  await request('/settings/instructions/presets', { method: 'POST', cookie, body: { name: 'Count context', text: 'Правило' } });
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const saved = await (await request(path, { method: 'PUT', cookie, body: {
    revision: chat.revision, gmMode: provider === 'anthropic', messages: [],
  } })).json() as SavedChat;
  const mock = mockGeneration((url, init) => {
    const body = JSON.parse(String(init?.body));
    if (provider === 'anthropic') {
      expect(url.pathname).toBe('/v1/messages/count_tokens');
      expect(body.system).toContain('You are the game master');
      expect(body.system).toContain('Правило');
      expect(body.tools).toContainEqual(expect.objectContaining({ name: 'publishScene' }));
      expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Открываю дверь' }] }]);
      return Response.json({ input_tokens: 35 });
    }
    expect(url.pathname).toBe('/v1beta/models/gemini-4-neon:countTokens');
    expect(body.generateContentRequest).toMatchObject({
      model: 'models/gemini-4-neon',
      systemInstruction: { parts: [{ text: 'Правило' }] },
      contents: [{ role: 'user', parts: [{ text: 'Открываю дверь' }] }],
    });
    return Response.json({ totalTokens: 35 });
  });
  try {
    const response = await request(`${path}/token-count`, { method: 'POST', cookie,
      body: { revision: saved.revision, draft: 'Открываю дверь' } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ kind: provider === 'anthropic' ? 'estimate' : 'provider', inputTokens: 35, contextTokens: 12 });
  } finally {
    mock.mockRestore();
  }
});

function gmProviderStream(content: string, calls: { name: string; arguments: object }[] = []) {
  const tool_calls = calls.map((call, index) => ({
    index, id: `call_${index}`, function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  }));
  const frame = { choices: [{ delta: { content, tool_calls }, finish_reason: calls.length ? 'tool_calls' : 'stop' }] };
  return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('keeps generation available when a saved subagent description cannot render', async () => {
  const cookie = createTestSession('invalid-description-owner');
  await saveGenerationPreset(cookie, 'openai', 'fixture-description-key');
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });
  const draft = { instructions: 'Summarize the request.', tools: [] };
  const create = (name: string, description: string) =>
    request('/agents', { method: 'POST', cookie, body: { ...draft, name, description } });
  const good = await (await create('Available', 'Summarizes requests')).json() as SavedAgent;
  const broken = await (await create('Missing variable', '{{ vars.difficulty }}')).json() as SavedAgent;
  expect(broken.descriptionIssue).toBe(true);
  expect(await (await request('/agents', { cookie })).json()).toEqual([good, broken]);

  let sentTool: LlmTool | undefined;
  const upstream = mockGeneration((_url, init) => {
    const input = JSON.parse(String(init?.body));
    sentTool = input.tools[0].function;
    expect(sentTool?.description).toContain(good.id);
    expect(sentTool?.description).not.toContain(broken.id);
    return gmProviderStream('Answer');
  });
  try {
    const response = await request(generatePath, { method: 'POST', cookie, body: {
      messages: greeting, tools: toolDeclarations(['subagent']), stream: true, includeToolDefinitions: true,
    } });
    expect(response.status).toBe(200);
    const events = (await response.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    expect(events[0]).toEqual({ type: 'tool_definitions', tools: [sentTool] });
    expect(events.at(-1)).toMatchObject({ type: 'done', completion: { finishReason: 'stop' } });
  } finally {
    upstream.mockRestore();
  }
});

test('rejects oversized provider requests after serialization', async () => {
  const cookie = createTestSession('provider-size-owner');
  await saveGenerationPreset(cookie, 'openai', 'fixture-size-key');
  let called = false;
  const mock = mockGeneration(() => {
    called = true;
    return new Response(null, { status: 500 });
  });
  try {
    const limit = 4 * 1024 * 1024;
    const body = { messages: [{ role: 'user', content: '' }] };
    body.messages[0]!.content = 'a'.repeat(limit - 8 - Buffer.byteLength(JSON.stringify(body)));
    const response = await request(generatePath, { method: 'POST', cookie, body });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ code: 'payload_too_large' });
    expect(called).toBe(false);
  } finally {
    mock.mockRestore();
  }
});

test.each(['models', 'openrouter/endpoints'])('cancels the provider catalog when the browser closes %s', async (route) => {
  const cookie = createTestSession('catalog-cancel-owner');
  const { id: keyId } = await (await addKey(cookie, 'openrouter', 'Catalog key', 'fixture-catalog-key')).json() as ProviderKey;
  const started = Promise.withResolvers<AbortSignal>();
  const upstream = Promise.withResolvers<Response>();
  const mock = mockGeneration((_url, init) => {
    started.resolve(init!.signal!);
    return upstream.promise;
  });
  const client = new AbortController();
  try {
    const pending = request(connectionPath + '/' + route, {
      method: 'POST', cookie, signal: client.signal, body: { provider: 'openrouter', model: 'author/model', keyId },
    });
    const signal = await Promise.race([started.promise, pending.then(() => { throw new Error('Expected an upstream request'); })]);
    const cancelled = once(signal, 'abort', { signal: AbortSignal.timeout(2_000) });
    client.abort();
    await expect(pending).rejects.toHaveProperty('name', 'AbortError');
    await cancelled;
    expect(signal.aborted).toBe(true);
  } finally {
    client.abort();
    upstream.resolve(new Response(null, { status: 502 }));
    mock.mockRestore();
  }
});

function blockSseWrite(prefix: string) {
  const blocked = Promise.withResolvers<ServerResponse>();
  server.prependOnceListener('request', (_request, response) => {
    const write = response.write;
    response.write = function (chunk, ...args) {
      const accepted = Reflect.apply(write, this, [chunk, ...args]) as boolean;
      if (!String(chunk).startsWith(prefix)) return accepted;
      response.write = write;
      blocked.resolve(response);
      return false;
    };
  });
  return blocked.promise;
}

test('waits for delegation activity to drain before calling the provider', async () => {
  const cookie = createTestSession('delegate-drain-owner');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'fixture-delegate-key');
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });
  let called = false;
  const mock = mockGeneration(() => {
    called = true;
    return Response.json({ choices: [{ message: { content: 'Answer' }, finish_reason: 'stop' }] });
  });
  const client = new AbortController();
  try {
    const blocked = blockSseWrite('event: activity');
    const reply = request('/llm/delegate', {
      method: 'POST', cookie, signal: client.signal, headers: { Accept: 'text/event-stream' }, body: { task: 'Summarize.' },
    });
    const response = await blocked;
    await Bun.sleep(25);
    expect(called).toBe(false);
    response.emit('drain');
    const output = await (await reply).text();
    expect(called).toBe(true);
    expect(output).toContain('event: done');
  } finally {
    client.abort();
    mock.mockRestore();
  }
});

test('applies the generation deadline while waiting to send final tool calls', async () => {
  const cookie = createTestSession('generation-drain-owner');
  await saveGenerationPreset(cookie, 'openai', 'fixture-generation-drain-key');
  const mock = mockGeneration(() => gmProviderStream('', [{ name: 'test_echo', arguments: { text: 'Done' } }]));
  const deadline = new AbortController();
  const timeout = AbortSignal.timeout;
  const timer = spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 120_000 ? deadline.signal : timeout(ms));
  const client = new AbortController();
  try {
    const blocked = blockSseWrite('event: tool_call');
    const reply = request(generatePath, { method: 'POST', cookie, signal: client.signal, body: { messages: greeting, stream: true } });
    await blocked;
    deadline.abort(new DOMException('Generation timed out', 'TimeoutError'));
    const output = await (await reply).text();
    expect(output).toContain('event: error');
    expect(output).toContain('"code":"timeout"');
    expect(output).not.toContain('event: done');
  } finally {
    client.abort();
    timer.mockRestore();
    mock.mockRestore();
  }
});

test('resolves persona, world and chat variables consistently while preserving saved messages and legacy lookups', async () => {
  const cookie = createTestSession('variable-owner');
  const persona: CreatePersona = {
    id: 'a'.repeat(32), name: 'Таня', description: 'Роль {{ vars.sex }}',
    variables: [{ name: 'sex', value: 'female', options: ['female', 'male'] }],
  };
  const previewPersona = (draft: CreatePersona) => request('/personas/preview', { method: 'POST', cookie, body: draft });
  expect(await (await previewPersona(persona)).json()).toEqual({ text: 'Роль female' });
  const invalid = await previewPersona({ ...persona, variables: [{ name: 'sex', value: 'extra', options: ['female'] }] });
  expect(await invalid.json()).toEqual({ code: 'persona_invalid', field: '/variables/0/value' });
  expect((await request('/personas', { method: 'POST', cookie, body: persona })).status).toBe(201);
  expect((await request('/personas/active', { method: 'PUT', cookie, body: { id: persona.id } })).status).toBe(200);
  const realm: Realm = { specVersion: '0.1.0', id: 'variable-world', title: 'Город', base: 'Роль {{ vars.sex }}',
    variables: [{ name: 'sex', value: 'male' }] };
  const world = await (await request('/realms', { method: 'POST', cookie, body: realm })).json() as SavedRealm;
  const text = '{{ persona.description }} / {{ persona.vars.sex }} / {{ vars.sex }}';
  expect((await request('/settings/instructions/presets', { method: 'POST', cookie, body: { name: 'Сцена', text } })).status).toBe(201);
  const openChat = async (body?: object) => (await request('/chats', { method: 'POST', cookie, body })).json() as Promise<SavedChat>;
  const chat = await openChat({ realmId: world.id });
  const alone = await openChat();
  const chatPath = `/chats/${chat.id}`;
  const preview = async (id: string) => (await request(`/settings/instructions/active?chat=${id}`, { cookie })).json();
  const getVariables = async () => (await request(`${chatPath}/variables`, { cookie })).json() as Promise<ChatVariable[]>;
  const change = (revision: number, value?: string) => request(`${chatPath}/variables`, { method: 'PUT', cookie,
    body: { revision, name: 'sex', owner: `persona:${persona.id}`, value } });
  const save = async (revision: number, messages: ChatMessage[]) => (await request(chatPath, { method: 'PUT', cookie, body: { revision, messages } })).json() as Promise<SavedChat>;

  expect(await preview(alone.id)).toMatchObject({ text: 'Роль female / female / female' });
  expect(await preview(chat.id)).toMatchObject({ text: 'Роль male / female / male' });
  expect(await getVariables()).toMatchObject([{ definition: persona.variables[0], value: 'male', source: 'world' }]);
  const message: ChatMessage = { id: 1, role: 'user', text: '{{ vars.sex }}', time: 1 };
  const before = await save(chat.revision, [message]);
  expect(before.messages[0]?.renderedText).toBe('male');
  expect((await change(before.revision, 'extra')).status).toBe(422);
  const changed = await (await change(before.revision, 'female')).json() as SavedChat;
  expect((await (await change(before.revision, 'female')).json() as SavedChat).revision).toBe(changed.revision);
  expect((await change(before.revision, 'male')).status).toBe(409);
  expect(await getVariables()).toMatchObject([{ value: 'female', source: 'chat', overridden: true }]);
  const after = await save(changed.revision, [message, { ...message, id: 2, time: 2 }]);
  expect(after.messages.map(({ renderedText }) => renderedText)).toEqual(['male', 'female']);
  const copyId = 'b'.repeat(32);
  expect((await request(`${chatPath}/copy`, { method: 'POST', cookie, body: { id: copyId } })).status).toBe(201);
  expect(await preview(copyId)).toMatchObject({ text: 'Роль female / female / female' });
  const reset = await (await change(after.revision)).json() as SavedChat;
  expect(await preview(chat.id)).toMatchObject({ text: 'Роль male / female / male' });

  const updateWorld = (revision: number, value: string) => request(`/realms/${world.id}`, { method: 'PUT', cookie,
    body: { revision, realm: { ...realm, variables: [{ name: 'sex', value, fixed: true }] } } });
  const lockedWorld = await (await updateWorld(world.revision, 'male')).json() as SavedRealm;
  expect(await getVariables()).toMatchObject([{ value: 'male', source: 'world', fixed: true }]);
  expect((await change(reset.revision, 'female')).status).toBe(422);
  expect(await preview(copyId)).toMatchObject({ text: 'Роль male / female / male' });
  expect((await updateWorld(lockedWorld.revision, 'extra')).status).toBe(200);
  expect(await getVariables()).toMatchObject([{ conflict: true }]);
  expect(await preview(chat.id)).toMatchObject({ code: 'prompt_template_invalid' });
});

test('previews a selected world start and renders imported character aliases in preview and chat', async () => {
  const cookie = createTestSession('start-preview-owner');
  const other = createTestSession('start-preview-other');
  const realm: Realm = {
    specVersion: '0.1.0', id: 'preview-harbor', title: 'Порт', base: 'Город у моря.',
    characters: [
      { id: 'lina', title: 'Лина', content: '{{char}} следит за маяком.' },
      { id: 'guard', title: 'Страж', content: '{{ char }} охраняет ворота.' },
    ],
    lorebook: [{ id: 'pier-history', title: 'Пирс', content: 'Сведения о пирсе хранит {{char}}.' }],
    starts: [
      { id: 'gate', title: 'У ворот', order: 2, scenario: 'На воротах замок.', characterIds: ['guard', 'lina'] },
      { id: 'pier', title: 'На пирсе', order: 1, scenario: 'Туман на пирсе.', greeting: 'Здесь {{char}}.',
        characterIds: ['lina'], loreEntryIds: ['pier-history'] },
    ],
  };
  const created = await request('/realms', { method: 'POST', cookie, body: realm });
  expect(created.status).toBe(201);
  const world = await created.json() as SavedRealm;
  const path = '/settings/instructions/preview';
  expect(await (await request(`${path}/worlds/${world.id}`, { cookie })).json()).toEqual({
    title: realm.title, starts: [{ id: 'pier', title: 'На пирсе' }, { id: 'gate', title: 'У ворот' }],
  });
  expect((await request(`${path}/worlds/${world.id}`, { cookie: other })).status).toBe(404);
  const preview = (startId?: string, text = '{{ world().context }}') =>
    request(path, { method: 'POST', cookie, body: { text, worldId: world.id, startId } });
  const pier = 'Порт\n\nГород у моря.\n\nТуман на пирсе.\n\nЛина\nЛина следит за маяком.\n\nПирс\nСведения о пирсе хранит Лина.';
  expect(await (await preview()).json()).toEqual({ text: 'Порт\n\nГород у моря.' });
  expect(await (await preview('pier')).json()).toEqual({ text: pier });
  expect(await (await preview('pier', '{{ world().entries[0].content }}')).json()).toEqual({ text: 'Лина следит за маяком.' });
  expect(await (await preview('gate')).json()).toEqual({
    text: 'Порт\n\nГород у моря.\n\nНа воротах замок.\n\nЛина\nЛина следит за маяком.\n\nСтраж\nСтраж охраняет ворота.',
  });
  const deleted = await preview('missing');
  expect(deleted.status).toBe(404);
  expect(await deleted.json()).toEqual({ code: 'realm_start_not_found', field: 'startId' });
  expect((await request(path, { method: 'POST', cookie, body: { text: '{{ world() }}', startId: 'pier' } })).status).toBe(400);
  const chat = await (await request('/chats', { method: 'POST', cookie, body: { realmId: world.id } })).json() as SavedChat;
  expect(chat.messages[0]?.text).toBe('Здесь Лина.');
  expect(await (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json()).toMatchObject({ text: pier });
  const alias = 'Имя [{{char}}].';
  expect(await (await preview('pier', alias)).json()).toEqual({ text: 'Имя [Лина].' });
  expect(await (await preview('gate', alias)).json()).toEqual({ text: 'Имя [].' });
  expect(await (await request(path, { method: 'POST', cookie, body: { text: alias } })).json()).toEqual({ text: 'Имя [].' });
  expect((await request('/settings/instructions/presets', { method: 'POST', cookie, body: { name: 'Импорт', text: alias } })).status).toBe(201);
  const standalone = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  expect(await (await request(`/settings/instructions/active?chat=${standalone.id}`, { cookie })).json()).toMatchObject({ text: 'Имя [].' });
});

test('uses saved world variables and start context in chat and game master instructions', async () => {
  const cookie = createTestSession('template-owner');
  const other = createTestSession('template-other');
  const realm: Realm = {
    specVersion: '0.1.0', id: 'city', title: 'Город', base: 'Старые башни. {{ vars.label }}. {% raw %}{{ untouched }}{% endraw %}.',
    characters: [{ id: 'guard', title: 'Страж', content: 'Дежурит у лестницы №{{ vars.difficulty }}.' }],
    starts: [{ id: 'night', title: 'Ночь', scenario: 'Часы пробили {{ 6 * 2 }}.', characterIds: ['guard'] }],
    variables: [{ name: 'difficulty', value: 3 }, { name: 'bonus', value: { active: true, points: [1, 2] } },
      { name: 'label', value: 'Порог {{ vars.difficulty }}' }],
  };
  const create = (body: Realm) => request('/realms', { method: 'POST', cookie, body });
  const duplicate = await create({ ...realm, variables: [...realm.variables!, realm.variables![0]!] });
  expect(await duplicate.json()).toEqual({ code: 'realm_variable_name_invalid', field: '/variables/3/name' });
  const world = await (await create(realm)).json() as SavedRealm;
  expect(world.realm.variables).toEqual(realm.variables);
  const text = [
    '@ set realm = world()',
    '@ set score = clamp((vars.difficulty + vars.bonus.points[0]) * 2, 0, 10)',
    '@ if realm.vars.bonus.active and score >= 7',
    '{{ "Ведущий" if chat.gm_mode else "Чат" }} · {{ chat.title }} · {{ score }}',
    '{{ realm.starts[0].context }}',
    '@ endif',
  ].join('\n');
  const path = '/settings/instructions';
  const preview = (source: string, owner = cookie) => request(`${path}/preview`, {
    method: 'POST', cookie: owner, body: { text: source, chatTitle: 'Предпросмотр', worldId: world.id },
  });
  const expectedWorld = 'Город\n\nСтарые башни. Порог 3. {{ untouched }}.\n\nЧасы пробили 12.\n\nСтраж\nДежурит у лестницы №3.';
  expect(await (await preview(text)).json()).toEqual({ text: `Чат · Предпросмотр · 8\n${expectedWorld}` });
  expect(await (await preview('{{ "visible" if world().constructor is defined else "hidden" }}')).json()).toEqual({ text: 'hidden' });
  const denied = await preview(text, other);
  expect(denied.status).toBe(404);
  expect(await denied.json()).toEqual({ code: 'realm_not_found' });
  const invalid = await request(`${path}/presets`, { method: 'POST', cookie, body: { name: 'Ошибка', text: '\n@ if' } });
  expect(invalid.status).toBe(422);
  expect(await invalid.json()).toEqual({ code: 'prompt_template_invalid', field: '2' });
  const preset = await request(`${path}/presets`, { method: 'POST', cookie, body: { name: 'Город ночью', text, worldId: world.id } });
  expect(preset.status).toBe(201);
  expect((await preset.json() as InstructionSettings).presets[0]).toMatchObject({ text, worldId: world.id, worldTitle: realm.title });

  const connectionPreset = await saveGenerationPreset(cookie, 'openai', 'template-test-key');
  expect((await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId: connectionPreset } })).status).toBe(200);
  expect((await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } })).status).toBe(200);
  const agentText = '{{ agent.name }} · {{ vars.difficulty }}';
  const agent = await request('/agents', { method: 'POST', cookie, body: {
    name: 'Летописец', description: 'Описывает мир {{ world().title }}.', instructions: agentText, tools: [], worldId: world.id,
  } });
  expect(agent.status).toBe(201);
  const savedAgent = await agent.json() as SavedAgent;
  expect(savedAgent).toMatchObject({ worldId: world.id, worldTitle: realm.title });
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const chatPath = `/chats/${chat.id}`;
  const messages: ChatMessage[] = [{ id: 1, role: 'user', text: 'Вхожу в город. {{ vars.difficulty + 1 }}', time: 1 }];
  const ordinary = await (await request(chatPath, { method: 'PUT', cookie, body: { revision: chat.revision, messages } })).json() as SavedChat;
  expect(ordinary.messages).toEqual([{ ...messages[0]!, renderedText: 'Вхожу в город. 4' }]);
  const renderPath = `${path}/active?chat=${chat.id}`;
  const active = await (await request(renderPath, { cookie })).json() as { text: string; messages: LlmRequest['messages'] };
  expect(active.text).toEqual(`Чат · ${ordinary.title} · 8\n${expectedWorld}`);
  expect(active.messages).toEqual([{ role: 'user', content: 'Вхожу в город. 4' }]);
  const sent: string[] = [];
  const mock = mockGeneration((_url, init) => {
    const { messages, stream, tools } = JSON.parse(String(init?.body));
    if (sent.length === 0) expect(tools[0].function.description).toContain('Описывает мир Город.');
    sent.push(messages[0].content);
    return stream ? gmProviderStream('', [{ name: 'publishScene', arguments: { text: 'Началась ночь.' } }])
      : Response.json({ choices: [{ message: { content: 'Началась ночь.' }, finish_reason: 'stop' }] });
  });
  try {
    const normalReply = await request(generatePath, { method: 'POST', cookie, body: {
      messages: [{ role: 'system', content: active.text }, ...active.messages], tools: toolDeclarations(['subagent']),
    } });
    expect(normalReply.status).toBe(200);
    const gm = await (await request(chatPath, { method: 'PUT', cookie, body: { revision: ordinary.revision, gmMode: true, messages } })).json() as SavedChat;
    const gmReply = await request(`${chatPath}/gm-reply`, { method: 'POST', cookie, body: { revision: gm.revision } });
    expect(gmReply.status).toBe(200);
    const scene = await gmReply.json() as SavedChat;
    const gmText = `Ведущий · ${gm.title} · 8\n${expectedWorld}`;
    expect(sent).toHaveLength(2);
    expect(sent[0]).toBe(active.text);
    expect(sent[1]).toContain(gmText);
    expect(scene.activity?.[0]?.entries[0]).toMatchObject({ kind: 'instruction', details: { instruction: gmText } });
    const agentResult = await request('/llm/delegate', {
      method: 'POST', cookie, headers: { Accept: 'text/event-stream' },
      body: { agentId: savedAgent.id, name: 'Вестник', task: 'Опиши город.' },
    });
    expect(agentResult.status).toBe(200);
    const events = (await agentResult.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    expect(events[0]).toMatchObject({ type: 'activity', entry: { kind: 'instruction', details: { instruction: 'Вестник · 3' } } });
    expect(events[1]).toMatchObject({ type: 'activity', entry: { kind: 'model', status: 'running' } });
    expect(sent[2]).toContain('Saved agent instructions:\nВестник · 3');
  } finally {
    mock.mockRestore();
  }
});

test('discovers account-owned agents and runs saved instructions with only the selected tools', async () => {
  const cookie = createTestSession('saved-agent-owner');
  const other = createTestSession('saved-agent-other');
  const draft: AgentDraft = {
    name: 'Кубики', description: 'Бросает кубики атаки.', instructions: 'Отвечай результатом атаки.', tools: ['roll_dice'],
  };
  const create = (body: object, actor = cookie) => request('/agents', { method: 'POST', cookie: actor, body });
  const created = await create(draft);
  expect(created.status).toBe(201);
  const agent = await created.json() as SavedAgent;
  expect(agent).toEqual({ ...draft, id: expect.any(String), revision: 0, enabled: true });
  const defense = await create({ ...draft, description: 'Бросает кубики защиты.', instructions: 'Отвечай результатом защиты.' });
  expect(defense.status).toBe(201);
  const secondAgent = await defense.json() as SavedAgent;
  expect(secondAgent).toMatchObject({ name: draft.name, tools: ['roll_dice'] });
  expect(secondAgent.id).not.toBe(agent.id);
  expect(await (await create({ ...draft, tools: ['subagent'] })).json()).toEqual({ code: 'agent_invalid', field: 'tools' });
  const path = `/agents/${agent.id}`;
  const rename = (actor: string) => request(path, { method: 'PUT', cookie: actor, body: { ...draft, name: 'Летописец', revision: agent.revision } });
  expect((await rename(other)).status).toBe(404);
  expect((await request(path, { method: 'DELETE', cookie: other, body: { revision: agent.revision } })).status).toBe(404);
  expect(await (await request('/agents', { cookie: other })).json()).toEqual([]);

  const presetId = await saveGenerationPreset(cookie, 'openai', 'saved-agent-key');
  for (const actor of [cookie, other]) await request('/settings/tools/subagent', { method: 'PUT', cookie: actor, body: { enabled: true } });
  await request('/settings/tools/test_echo', { method: 'PUT', cookie, body: { enabled: true } });
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  const delegate = (body: object, actor = cookie) => request('/llm/delegate', { method: 'POST', cookie: actor, body });
  const task = 'Проверь атаку.';
  expect(await (await delegate({ task, agentId: agent.id }, other)).json()).toMatchObject({ isError: true });
  expect((await delegate({ task, agentId: 'roll_dice' })).status).toBe(400);
  const upstream: { messages: { role: string; content: string }[]; tools: { function: { name: string; description: string } }[] }[] = [];
  const mock = mockGeneration((_url, init) => {
    upstream.push(JSON.parse(String(init?.body)));
    if (upstream.length === 2) return Response.json({ choices: [{
      message: { tool_calls: [{ id: 'forbidden', function: { name: 'test_echo', arguments: '{"text":"ping"}' } }] },
      finish_reason: 'tool_calls',
    }] });
    return Response.json({ choices: [{ message: { content: 'Выпало 3.' }, finish_reason: 'stop' }] });
  });
  const signal = new AbortController().signal;
  const call = (id: string, text: string, agentId = agent.id, name?: string) => ({
    type: 'toolCall' as const, id, name: 'subagent', arguments: { agentId, task: text, ...(name && { name }) },
  });
  const execute = async (input: object) => (await delegate(input)).json() as Promise<DelegateTaskResult>;
  try {
    expect((await request(generatePath, { method: 'POST', cookie, body: { messages: greeting, tools: toolDeclarations(['subagent']) } })).status).toBe(200);
    const description = upstream[0]!.tools[0]!.function.description;
    for (const field of [agent.id, draft.name, draft.description, secondAgent.id, secondAgent.description]) expect(description).toContain(field);
    expect(description).not.toContain(draft.instructions);

    const { entry } = await runToolCall(call('first', task), ['subagent'], {
      signal, id: 'first', history: [], delegateTask: createSubagentBatch([], execute),
    });
    expect(entry.result).toMatchObject({ answer: 'Выпало 3.', name: draft.name, toolCalls: [{ name: 'test_echo', isError: true }] });
    expect(upstream[1]!.messages[0]!.content).toContain(draft.instructions);
    expect(upstream[1]!.tools.map(({ function: tool }) => tool.name)).toEqual(['roll_dice']);

    const renamed = await rename(cookie);
    expect(renamed.status).toBe(200);
    const latest = await renamed.json() as SavedAgent;
    expect(latest.revision).toBe(agent.revision + 1);
    expect(await (await rename(cookie)).json()).toEqual(latest);
    const stale = await request(path, { method: 'PUT', cookie, body: { ...draft, revision: agent.revision, description: 'Другая правка' } });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ code: 'agent_conflict' });
    expect(await (await request(path, { cookie })).json()).toEqual(latest);
    expect((await request(path, { cookie: other })).status).toBe(404);
    const batch = createSubagentBatch([entry], execute);
    const followUp = 'Проверь ещё раз.';
    const result = await runToolCall(call('second', followUp), ['subagent'], { signal, id: 'second', history: [entry], delegateTask: batch });
    expect(result.entry.result).toEqual({ answer: 'Выпало 3.', name: 'Летописец' });
    expect(upstream[3]!.messages.slice(1)).toEqual([
      { role: 'user', content: task }, { role: 'assistant', content: 'Выпало 3.' }, { role: 'user', content: followUp },
    ]);
    const defenseTask = 'Проверь защиту.';
    const otherRun = await runToolCall(call('defense', defenseTask, secondAgent.id), ['subagent'], {
      signal, id: 'defense', history: [entry], delegateTask: batch,
    });
    expect(otherRun.entry.result).toEqual({ answer: 'Выпало 3.', name: secondAgent.name });
    expect(upstream[4]!.messages[0]!.content).toContain(secondAgent.instructions);
    expect(upstream[4]!.messages.slice(1)).toEqual([{ role: 'user', content: defenseTask }]);

    const names = ['Первая атака', 'Вторая атака'];
    const instances = await Promise.all(names.map((name) => runToolCall(call(name, 'Брось кубик.', agent.id, name), ['subagent'], {
      signal, id: name, history: [entry], delegateTask: batch,
    })));
    expect(instances.map(({ entry }) => entry.result)).toEqual(names.map((name) => ({ answer: 'Выпало 3.', name })));
    expect(upstream.slice(5).map(({ messages }) => messages.slice(1))).toEqual(names.map(() => [{ role: 'user', content: 'Брось кубик.' }]));
    const instanceHistory = [entry, ...instances.map(({ entry }) => entry)];
    await runToolCall(call('instance follow-up', followUp, agent.id, names[0]), ['subagent'], {
      signal, id: 'instance follow-up', history: instanceHistory, delegateTask: createSubagentBatch(instanceHistory, execute),
    });
    expect(upstream.at(-1)!.messages.slice(1)).toEqual([
      { role: 'user', content: 'Брось кубик.' }, { role: 'assistant', content: 'Выпало 3.' }, { role: 'user', content: followUp },
    ]);
    const secondSession = issueTestSession('saved-agent-owner');
    expect((await rename(secondSession)).status).toBe(200);
    const setEnabled = (enabled: boolean, revision: number, actor = cookie) =>
      request(`${path}/enabled`, { method: 'PUT', cookie: actor, body: { enabled, revision } });
    expect((await setEnabled(false, latest.revision, other)).status).toBe(404);
    const disabled = { ...latest, enabled: false, revision: latest.revision + 1 };
    expect(await (await setEnabled(false, latest.revision)).json()).toEqual(disabled);
    expect(await (await setEnabled(false, latest.revision)).json()).toEqual(disabled);
    expect((await setEnabled(true, latest.revision, secondSession)).status).toBe(409);
    expect(await (await request(path, { cookie })).json()).toEqual(disabled);
    const beforeDisabledCall = upstream.length;
    expect(await (await delegate({ task, agentId: agent.id })).json()).toEqual({
      isError: true, result: 'Saved agent is disabled. Choose an available agent.',
    });
    expect(upstream).toHaveLength(beforeDisabledCall);
    const generateWithCatalog = () => request(generatePath, {
      method: 'POST', cookie, body: { messages: greeting, tools: toolDeclarations(['subagent']) },
    });
    expect((await generateWithCatalog()).status).toBe(200);
    expect(upstream.at(-1)!.tools[0]!.function.description).not.toContain(agent.id);
    expect(upstream.at(-1)!.tools[0]!.function.description).toContain(secondAgent.id);
    const enabled = { ...disabled, enabled: true, revision: disabled.revision + 1 };
    expect(await (await setEnabled(true, disabled.revision)).json()).toEqual(enabled);
    expect((await generateWithCatalog()).status).toBe(200);
    expect(upstream.at(-1)!.tools[0]!.function.description).toContain(agent.id);
    expect(await (await delegate({ task, agentId: agent.id })).json()).toEqual({ result: { answer: 'Выпало 3.', name: enabled.name } });
    const remove = (revision: number) => request(path, { method: 'DELETE', cookie, body: { revision } });
    expect((await request(path, { method: 'DELETE', cookie })).status).toBe(400);
    const staleDelete = await remove(agent.revision);
    expect(staleDelete.status).toBe(409);
    expect(await staleDelete.json()).toEqual({ code: 'agent_conflict' });
    expect(await (await request(path, { cookie })).json()).toEqual(enabled);
    expect((await remove(enabled.revision)).status).toBe(204);
    expect(await (await request('/agents', { cookie })).json()).toEqual([secondAgent]);
    expect(await (await delegate({ task, agentId: agent.id })).json()).toMatchObject({ isError: true });
  } finally {
    mock.mockRestore();
  }
});

test('delegates a task using the active connection preset when it is selected for the subagent', async () => {
  const cookie = createTestSession('subagent-owner');
  const other = createTestSession('subagent-other');
  const otherPresetId = await saveGenerationPreset(cookie, 'openai', 'other-preset-test-key', 'other-model');
  const presetId = await saveGenerationPreset(cookie, 'openrouter', 'worker-test-key', 'author/worker');
  const foreignPresetId = await saveGenerationPreset(other, 'openai', 'other-test-key');
  const select = (presetId: string) => request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  const task = 'Проверь, согласуются ли две даты.';
  const delegate = (input: object = { task }) => request('/llm/delegate', {
    method: 'POST', cookie, body: input,
  });
  const note = 'Сравнить местные часовые пояса.';
  const history = [{ task: 'Найди даты.', answer: '3 и 4 марта.', notes: [note] }];

  expect((await delegate({ task: ' ' })).status).toBe(400);
  expect((await delegate({ task, name: '\nХронолог' })).status).toBe(400);
  expect((await delegate({ task, history })).status).toBe(400);
  expect((await delegate({ task, name: 'Хронолог', history: [{ ...history[0], notes: [' '] }] })).status).toBe(400);
  expect(await (await delegate()).json()).toEqual({ isError: true, result: 'Tool is not enabled.' });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });
  expect(await (await delegate()).json()).toMatchObject({ isError: true, result: expect.stringContaining('Tools settings') });
  const selected = await (await select(presetId)).json() as ToolsResponse;
  expect(selected).toEqual({
    enabled: ['subagent'], subagent: { presetId, presets: [
      { id: otherPresetId, name: 'openai', model: 'other-model', provider: 'openai' },
      { id: presetId, name: 'openrouter', model: 'author/worker', provider: 'openrouter' },
    ] },
  });
  expect((await select(foreignPresetId)).status).toBe(404);
  expect(await (await request(connectionPath, { cookie })).json()).toMatchObject({ activePresetId: presetId });

  let calls = 0;
  const mock = mockGeneration((_url, init) => {
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer worker-test-key');
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ model: 'author/worker', stream: false });
    expect(body.tools).toBeUndefined();
    const previous = ++calls === 3 ? [
      { role: 'user', content: history[0]!.task },
      { role: 'assistant', content: expect.stringContaining(JSON.stringify(note)) },
    ] : [];
    expect(body.messages).toEqual([{ role: 'system', content: expect.any(String) }, ...previous, { role: 'user', content: task }]);
    if (calls === 2) return new Response(null, { status: 429 });
    return Response.json({ choices: [{ message: { content: 'Вторая дата на день раньше.' }, finish_reason: 'stop' }] });
  });
  try {
    expect(await (await delegate()).json()).toEqual({ result: { answer: 'Вторая дата на день раньше.' } });
    expect(await (await delegate()).json()).toMatchObject({ isError: true, result: expect.stringContaining('provider_rate_limit') });
    expect(await (await delegate({ task, name: 'Хронолог', history })).json()).toEqual({ result: {
      answer: 'Вторая дата на день раньше.', name: 'Хронолог',
    } });
    expect(calls).toBe(3);
    expect((await request(`${connectionPath}/presets/${presetId}`, { method: 'DELETE', cookie, body: { revision: 0 } })).status).toBe(200);
    expect(await (await request('/settings/tools', { cookie })).json()).toMatchObject({ subagent: { presetId: null } });
  } finally {
    mock.mockRestore();
  }
});

test('configures tools for temporary agents independently from the chat', async () => {
  const cookie = createTestSession('temporary-agent-owner');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'temporary-agent-key');
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });
  await request('/settings/tools/test_echo', { method: 'PUT', cookie, body: { enabled: true } });
  const settings = (tools: string[] | null) => request('/settings/tools/temporary-agent-tools', {
    method: 'PUT', cookie, body: { tools },
  });
  expect((await settings(['subagent'])).status).toBe(400);
  expect((await settings(['roll_dice', 'roll_dice'])).status).toBe(400);
  expect(await (await settings(['roll_dice'])).json()).toMatchObject({
    enabled: ['subagent', 'test_echo'], temporaryAgentTools: ['roll_dice'],
  });

  const received: { name: string; description: string }[][] = [];
  const mock = mockGeneration((_url, init) => {
    const body = JSON.parse(String(init?.body));
    received.push(body.tools?.map(({ function: tool }: { function: { name: string; description: string } }) => tool) ?? []);
    return Response.json({ choices: [{ message: { content: 'Готово.' }, finish_reason: 'stop' }] });
  });
  const delegate = (name?: string) => request('/llm/delegate', { method: 'POST', cookie, body: { task: 'Брось кубики.', name } });
  try {
    expect((await request(generatePath, { method: 'POST', cookie, body: { messages: greeting, tools: toolDeclarations(['subagent', 'test_echo']) } })).status).toBe(200);
    expect(received[0]!.map(({ name }) => name)).toEqual(['test_echo', 'subagent']);
    expect(received[0]![1]!.description).toContain('Tools for temporary agents: roll_dice.');
    expect(await (await delegate()).json()).toEqual({ result: { answer: 'Готово.' } });
    expect(received[1]!.map(({ name }) => name)).toEqual(['roll_dice']);

    expect(await (await settings([])).json()).toMatchObject({ temporaryAgentTools: [] });
    expect(await (await delegate('Тест')).json()).toEqual({ result: { answer: 'Готово.', name: 'Тест' } });
    expect(received[2]).toEqual([]);
    expect(await (await settings(null)).json()).not.toHaveProperty('temporaryAgentTools');
    expect((await delegate()).status).toBe(200);
    expect(received[3]!.map(({ name }) => name)).toEqual(['test_echo']);
  } finally {
    mock.mockRestore();
  }
});

test('cancels subagent generation when the calling chat disconnects', async () => {
  const cookie = createTestSession('subagent-cancel');
  const presetId = await saveGenerationPreset(cookie, 'openrouter', 'worker-test-key');
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });

  const started = Promise.withResolvers<AbortSignal>();
  const upstream = Promise.withResolvers<Response>();
  const mock = mockGeneration((_url, init) => {
    started.resolve(init!.signal!);
    return upstream.promise;
  });
  const client = new AbortController();
  try {
    const reply = request('/llm/delegate', {
      method: 'POST', cookie, signal: client.signal, body: { task: 'Проверь расчёт.' },
    });
    const signal = await Promise.race([started.promise, reply.then(() => { throw new Error('Expected a subagent request'); })]);
    const cancelled = once(signal, 'abort', { signal: AbortSignal.timeout(2_000) });
    client.abort();
    await expect(reply).rejects.toHaveProperty('name', 'AbortError');
    await cancelled;
    expect(signal.aborted).toBe(true);
  } finally {
    client.abort();
    upstream.resolve(new Response(null, { status: 502 }));
    mock.mockRestore();
  }
});

test('a subagent can roll dice, read the actual faces and save the trace for the calling model', async () => {
  const cookie = createTestSession('subagent-dice');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'worker-test-key');
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  for (const tool of ['subagent', 'roll_dice', 'getRollDetails']) {
    await request(`/settings/tools/${tool}`, { method: 'PUT', cookie, body: { enabled: true } });
  }

  let round = 0;
  let rollId = '';
  let answer = '';
  const toolResponse = (...calls: { id: string; name: string; arguments: object }[]) => Response.json({ choices: [{
    message: { tool_calls: calls.map(({ id, name, arguments: args }) => ({ id, function: { name, arguments: JSON.stringify(args) } })) },
    finish_reason: 'tool_calls',
  }] });
  const mock = mockGeneration((_url, init) => {
    const { tools, messages } = JSON.parse(String(init?.body));
    expect(tools.map(({ function: { name } }: { function: { name: string } }) => name)).toEqual(['roll_dice', 'getRollDetails']);
    switch (++round) {
      case 1:
        return toolResponse(
          { id: 'dice', name: 'roll_dice', arguments: { rolls: { d20: '1d20', d8x3: '3d8', d12: '1d12' } } },
          { id: 'disabled', name: 'test_echo', arguments: { text: 'disabled' } },
          { id: 'nested', name: 'subagent', arguments: { task: 'Nested delegation' } },
        );
      case 2: {
        const [dice, disabled, nested] = messages.slice(-3);
        expect(disabled).toMatchObject({ role: 'tool', tool_call_id: 'disabled', content: '{"error":"Tool is not enabled."}' });
        expect(nested).toMatchObject({ role: 'tool', tool_call_id: 'nested', content: '{"error":"Tool is not enabled."}' });
        const { rollId: id } = JSON.parse(dice.content);
        rollId = id;
        expect(rollId).toMatch(/^sub_/);
        return toolResponse({ id: 'details', name: 'getRollDetails', arguments: { rollIds: [rollId] } });
      }
      case 3: {
        const { rolls } = JSON.parse(messages.at(-1).content);
        const faces = rolls[0].result.details.find(({ path }: { path: string[] }) => path[0] === 'd8x3').dice[0].results as number[];
        expect(faces).toHaveLength(3);
        expect(faces.every((value) => value >= 1 && value <= 8)).toBe(true);
        const { d20, d8x3, d12 } = rolls[0].result.values;
        expect(d20).toBeGreaterThanOrEqual(1);
        expect(d20).toBeLessThanOrEqual(20);
        expect(d12).toBeGreaterThanOrEqual(1);
        expect(d12).toBeLessThanOrEqual(12);
        expect(faces.reduce((sum, value) => sum + value, 0)).toBe(d8x3);
        answer = `d20: ${d20}; 3d8: ${faces.join(' + ')} = ${d8x3}; d12: ${d12}`;
        return Response.json({ choices: [{ message: { content: answer }, finish_reason: 'stop' }] });
      }
      default:
        throw new Error('Unexpected subagent generation round');
    }
  });

  try {
    const signal = new AbortController().signal;
    const { entry, message } = await runToolCall({
      type: 'toolCall', id: 'delegate', name: 'subagent', arguments: { name: 'Subagent-B', task: 'Брось d20, 3d8 и d12.' },
    }, ['subagent'], {
      signal, id: 'delegate', history: [],
      delegateTask: async (body) => (await request('/llm/delegate', { method: 'POST', cookie, body })).json() as Promise<DelegateTaskResult>,
    });
    expect(round).toBe(3);
    expect(message.content).toEqual({ answer, name: 'Subagent-B', rollIds: [rollId] });
    const stored = JSON.parse(JSON.stringify(entry)) as ChatToolCall;
    const lookup = await runToolCall({ type: 'toolCall', id: 'lookup', name: 'getRollDetails', arguments: { rollIds: [rollId] } },
      ['getRollDetails'], { signal, id: 'lookup', history: [stored] });
    expect(lookup.message.content).toMatchObject({ rolls: [{ rollId, tool: 'roll_dice', result: { details: expect.any(Array) } }] });
    expect(entry.result).toMatchObject({ answer, toolCalls: expect.arrayContaining([{ id: rollId, name: 'roll_dice',
      arguments: expect.any(Object), result: expect.objectContaining({ details: expect.any(Array) }), modelResult: expect.any(Object),
    }]) });
  } finally {
    mock.mockRestore();
  }
});

test('restores a named GM subagent’s private history across published scenes', async () => {
  const cookie = createTestSession('gm-subagent-owner');
  const presetId = await saveGenerationPreset(cookie, 'openrouter', 'gm-worker-test-key', 'author/worker');
  await saveGenerationPreset(cookie, 'openai', 'gm-main-test-key', 'main-model');
  const instruction = 'Описывай сцену в настоящем времени.';
  expect((await request('/settings/instructions/presets', { method: 'POST', cookie, body: { name: 'Стиль', text: instruction } })).status).toBe(201);
  expect((await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } })).status).toBe(200);
  expect((await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } })).status).toBe(200);
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const saved = await (await request(path, { method: 'PUT', cookie, body: {
    revision: chat.revision, gmMode: true, messages: [{ id: 1, role: 'user', text: 'Открываю дверь', time: 1 }],
  } })).json() as SavedChat;

  const task = 'Предложи тайную причину потухшего света.';
  const answer = 'Хозяин дома спрятался в подвале.';
  const name = 'Автор тайн';
  const followUp = 'Развей тайну короткой подсказкой.';
  const secondAnswer = 'Из подвала слышен кашель.';
  const models: string[] = [];
  const prompts: { role: string; content: string }[] = [];
  const mainToolRounds: LlmTool[][] = [];
  const mock = mockGeneration((_url, init) => {
    const body = JSON.parse(String(init?.body));
    models.push(body.model);
    prompts.push(body.messages[0]);
    const round = models.length;
    if (body.model === 'main-model') mainToolRounds.push(body.tools.map((tool: { function: LlmTool }) => tool.function));
    if (round === 1 || round === 4) {
      expect(body.tools.map(({ function: { name } }: { function: { name: string } }) => name)).toEqual(['subagent', 'publishScene']);
      if (round === 4) expect(body.messages[0].content).toContain(name);
      return gmProviderStream('', [{ name: 'subagent', arguments: { name, task: round === 1 ? task : followUp } }]);
    }
    if (round === 2 || round === 5) {
      const expected = [{ role: 'user', content: task }];
      if (round === 5) expected.push({ role: 'assistant', content: answer }, { role: 'user', content: followUp });
      expect(body.messages[0].content).toContain(name);
      expect(body.messages.slice(1)).toEqual(expected);
      expect(body.tools).toBeUndefined();
      return Response.json({ choices: [{ message: { content: round === 2 ? answer : secondAnswer }, finish_reason: 'stop' }] });
    }
    expect(body.messages.at(-1)).toEqual({
      role: 'tool', tool_call_id: 'call_0', content: JSON.stringify({ answer: round === 3 ? answer : secondAnswer, name }),
    });
    return gmProviderStream('', [{ name: 'publishScene', arguments: { text: 'В коридоре темно.' } }]);
  });
  try {
    const reply = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: saved.revision } });
    expect(reply.status).toBe(200);
    const scene = await reply.json() as SavedChat;
    const modelEntries = scene.activity?.at(-1)?.entries.filter(({ kind }) => kind === 'model');
    expect(modelEntries?.map(({ details }) => details.toolDefinitions)).toEqual(mainToolRounds);
    expect(scene.messages.at(-1)).toEqual({ id: 2, role: 'assistant', text: 'В коридоре темно.', time: expect.any(Number),
      replyContext: { personaId: null, instructionVersion: expect.any(String), model: { provider: 'openai', model: 'main-model' } } });
    expect(db.query<{ turn_json: string }, []>('SELECT turn_json FROM chat_private_turns').get()?.turn_json).toContain(answer);
    const next = await (await request(path, { method: 'PUT', cookie, body: {
      revision: scene.revision, messages: [...scene.messages, { id: 3, role: 'user', text: 'Прислушиваюсь.', time: 3 }],
    } })).json() as SavedChat;
    const second = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: next.revision } });
    expect(second.status).toBe(200);
    const published = await second.text();
    for (const secret of [answer, secondAnswer, name]) expect(published).not.toContain(secret);
    expect(models).toEqual(['main-model', 'author/worker', 'main-model', 'main-model', 'author/worker', 'main-model']);
    for (const [index, { role, content }] of prompts.entries()) {
      expect(role).toBe('system');
      if (models[index] === 'main-model') {
        expect(content).toContain(instruction);
        expect(content).toContain('Only text sent via publishScene is shown to the player.');
      } else {
        expect(content).not.toContain(instruction);
      }
    }
  } finally {
    mock.mockRestore();
  }
});

test('opens chats from owned realms and keeps the selected start with the conversation', async () => {
  const cookie = createTestSession('realm-chat-owner');
  const other = createTestSession('realm-chat-other');
  await saveGenerationPreset(cookie, 'openai', 'realm-start-test-key', 'gpt-5.4');
  const storm = 'Волны бьют о берег. Гремит гром.';
  const realm: Realm = {
    specVersion: '0.1.0', id: 'island', title: 'Остров', base: 'Город на берегу',
    avatar: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mMAAQAABQABoIJXOAAAAABJRU5ErkJggg==',
    starts: [
      { id: 'storm', title: 'Шторм', order: 2, scenario: storm },
      { id: 'port', title: 'Порт', order: 1, greeting: 'Добро пожаловать в {{ world().title }}.' },
    ],
  };
  const createRealm = async (body: Realm) => (await (await request('/realms', { cookie, method: 'POST', body })).json()) as SavedRealm;
  const savedRealm = await createRealm(realm);
  const body = { realmId: savedRealm.id, id: '1'.repeat(32) };
  const createChat = (body: object, owner = cookie) => request('/chats', { method: 'POST', cookie: owner, body });
  expect((await createChat({ realmId: savedRealm.id }, other)).status).toBe(404);
  const created = await createChat(body);
  expect(created.status).toBe(201);
  const chat = await created.json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const tokenLog = async ({ revision }: SavedChat) => {
    const response = await request(`${path}/token-log?revision=${revision}`, { cookie });
    expect(response.status).toBe(200);
    return await response.json() as { openingTokens?: number };
  };
  const title = `${realm.title} — ${new Date(chat.createdAt).toISOString().slice(0, 10)}`;
  expect(chat).toMatchObject({ id: body.id, realmId: savedRealm.id, title, replyVariants: { 1: { index: 0, total: 2 } },
    realm: { id: savedRealm.id, title: realm.title, hasAvatar: true },
    messages: [{ id: 1, role: 'assistant', text: 'Добро пожаловать в Остров.', realmStart: { id: 'port', title: 'Порт' } }],
  });
  expect(await (await request('/chats', { cookie })).json()).toEqual([
    { id: chat.id, title, createdAt: chat.createdAt, updatedAt: chat.updatedAt, revision: chat.revision, realmId: savedRealm.id, realmTitle: realm.title,
      realmHasAvatar: true, lastMessage: 'Добро пожаловать в Остров.' },
  ]);
  expect(await (await createChat(body)).json()).toEqual(chat);
  expect(await (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json()).toMatchObject({
    text: 'Остров\n\nГород на берегу',
    openingMessage: true,
    messages: [{ role: 'assistant', parts: [{ type: 'text', text: 'Добро пожаловать в Остров.' }] }],
  });
  expect(await tokenLog(chat)).toEqual({ openingTokens: 8 });

  const selected = await request(`${path}/reply-variant`, { method: 'PUT', cookie, body: { revision: chat.revision, replyId: 1, index: 1 } });
  expect(selected.status).toBe(200);
  const second = await selected.json() as SavedChat;
  expect(second).toMatchObject({ realmId: savedRealm.id, replyVariants: { 1: { index: 1, total: 2 } },
    messages: [{ id: 1, role: 'assistant', text: storm, realmStart: { id: 'storm', title: 'Шторм' } }],
  });
  expect(await tokenLog(second)).toEqual({ openingTokens: 13 });
  const saved = await request(path, { method: 'PUT', cookie, body: { revision: second.revision, messages: [
    { ...second.messages[0]!, realmStart: { id: 'port', title: 'Подмена' } },
    { id: 2, role: 'user', text: 'Я ищу укрытие.', time: 2 },
  ] } });
  expect(saved.status).toBe(200);
  const continued = await saved.json() as SavedChat;
  expect(continued).toMatchObject({ title, realmId: savedRealm.id, messages: [second.messages[0]!, { id: 2, role: 'user' }] });
  expect(await (await request(path, { cookie })).json()).toEqual(continued);
  const prepared = await (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json() as
    ActiveChatInstruction & { messages: LlmRequest['messages'] };
  expect(prepared).toEqual({
    text: 'Остров\n\nГород на берегу',
    openingMessage: true,
    messages: [{ role: 'assistant', parts: [{ type: 'text', text: storm }] }, { role: 'user', content: 'Я ищу укрытие.' }],
    replyContext: { personaId: null, instructionVersion: null },
  });
  const upstreamMessages: unknown[] = [];
  const upstream = mockGeneration((_url, init) => {
    upstreamMessages.push(JSON.parse(String(init?.body)).messages);
    return Response.json({ choices: [{ message: { content: 'Здесь есть укрытие.' }, finish_reason: 'stop' }] });
  });
  try {
    const system = { role: 'system' as const, content: prepared.text };
    const generate = (openingMessage?: true) => request('/llm/generate', { method: 'POST', cookie, body: {
      messages: [system, ...prepared.messages], inputTokenBreakdown: true, openingMessage,
    } });
    const generated = await generate(prepared.openingMessage);
    expect(generated.status).toBe(200);
    expect(await generated.json()).toMatchObject({ inputBreakdown: { openingTokens: 13 } });
    expect(upstreamMessages).toEqual([[system, { role: 'assistant', content: storm }, { role: 'user', content: 'Я ищу укрытие.' }]]);
    const unmarked = await generate();
    expect(unmarked.status).toBe(200);
    expect(((await unmarked.json()) as LlmCompletion).inputBreakdown).not.toHaveProperty('openingTokens');
    expect((await request('/llm/generate', { method: 'POST', cookie, body: {
      messages: [prepared.messages[0], system, prepared.messages[1]],
    } })).status).toBe(400);
  } finally {
    upstream.mockRestore();
  }

  const realmPath = `/realms/${savedRealm.id}`;
  const updated = await request(realmPath, { method: 'PUT', cookie, body: {
    realm: { ...realm, title: 'Каменный остров', avatar: undefined, starts: [realm.starts![1]] }, revision: savedRealm.revision,
  } });
  expect(updated.status).toBe(200);
  const reopened = await (await request(path, { cookie })).json() as SavedChat;
  expect(reopened.realm).toEqual({ id: savedRealm.id, title: 'Каменный остров' });
  expect(await (await request('/chats', { cookie })).json()).toEqual([
    { id: chat.id, title, createdAt: chat.createdAt, updatedAt: reopened.updatedAt, revision: reopened.revision, realmId: savedRealm.id, realmTitle: 'Каменный остров',
      lastMessage: 'Я ищу укрытие.' },
  ]);
  const renamed = await request(`${path}/title`, { method: 'PUT', cookie, body: { title: 'Укрытие' } });
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toEqual({ id: chat.id, title: 'Укрытие', createdAt: chat.createdAt, updatedAt: reopened.updatedAt, revision: reopened.revision, realmId: savedRealm.id });
  expect(await (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json()).toMatchObject({
    text: 'Каменный остров\n\nГород на берегу',
  });
  expect((await request(realmPath, { method: 'DELETE', cookie })).status).toBe(204);
  const detached = await (await request(path, { cookie })).json() as SavedChat;
  expect(detached.realmId).toBeUndefined();
  expect(detached.realm).toBeUndefined();
  expect(await (await request('/chats', { cookie })).json()).toEqual([
    { id: detached.id, title: detached.title, createdAt: chat.createdAt, updatedAt: detached.updatedAt, revision: detached.revision, lastMessage: 'Я ищу укрытие.' },
  ]);
  expect(detached.messages).toEqual(continued.messages);
  expect(detached.replyVariants).toEqual(continued.replyVariants);

  const emptyRealm = await createRealm({ ...realm, id: 'empty-island', starts: undefined });
  const empty = await (await createChat({ realmId: emptyRealm.id })).json() as SavedChat;
  expect(empty).toMatchObject({ realmId: emptyRealm.id, title: `${realm.title} — ${new Date(empty.createdAt).toISOString().slice(0, 10)}`, messages: [] });
  expect(empty.replyVariants).toBeUndefined();
});

test('manages embedding presets per account and uses only owned OpenRouter keys', async () => {
  const cookie = createTestSession('embedding-settings-owner');
  const other = createTestSession('embedding-settings-other');
  const path = '/settings/embeddings';
  const presets = `${path}/presets`;
  const key = await (await addKey(cookie, 'openrouter', 'Embeddings', 'fixture-router-key')).json() as ProviderKey;
  const settings = { enabled: true, provider: 'openrouter' as const, model: 'openai/text-embedding-3-small', keyId: key.id, minScore: 0.55 };
  const create = (actor = cookie, body: object = { ...settings, name: 'Remote' }) => request(presets, { method: 'POST', cookie: actor, body });
  const unauthorized = await create(other);
  expect(unauthorized.status).toBe(400);
  expect(await unauthorized.json()).toEqual({ code: 'provider_key_not_found' });
  let probed = 0;
  const mock = mockGeneration((url, init) => {
    expect(url.pathname).toBe('/api/v1/embeddings');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-router-key');
    expect(JSON.parse(String(init?.body)).input).toEqual(['Kuroko embedding connection test.']);
    probed++;
    return Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] });
  });
  try {
    const check = await request(`${path}/check`, { method: 'POST', cookie, body: settings });
    expect(await check.json()).toEqual({ dimensions: 3 });
    const result = await create();
    expect(result.status).toBe(201);
    const state = await result.json() as WorldSearchSettingsState;
    const id = state.activePresetId;
    if (id === null) throw new Error('Expected the preset to be active.');
    expect(state).toEqual({ activePresetId: id, presets: [{ ...settings, id, name: 'Remote', revision: 0, dimensions: 3 }],
      keys: [{ id: key.id, name: key.name }], index: { ready: 0, total: 0 } });
    expect(await (await request(path, { cookie })).json()).toEqual(state);
    expect((await create()).status).toBe(409);
    expect(await (await request(path, { cookie: other })).json()).toMatchObject({ activePresetId: null, presets: [], keys: [] });
    expect((await request(`${presets}/${id}/apply`, { method: 'PUT', cookie: other })).status).toBe(404);

    const put = () => request(`${presets}/${id}`, { method: 'PUT', cookie, body: { ...settings, minScore: 0.7, revision: 0 } });
    expect(await (await put()).json()).toMatchObject({ activePresetId: id, presets: [{ id, dimensions: 3, minScore: 0.7, revision: 1 }] });
    expect((await put()).status).toBe(409);
    const copy = await request(`${presets}/${id}/copy`, { method: 'POST', cookie, body: { name: 'Remote copy' } });
    expect(copy.status).toBe(201);
    const copied = await copy.json() as WorldSearchSettingsState;
    const replica = copied.presets.find(({ id: candidate }) => candidate !== id)!;
    expect(copied.activePresetId).toBe(id);
    expect(replica).toMatchObject({ ...settings, name: 'Remote copy', revision: 0, dimensions: 3, minScore: 0.7 });
    expect(await (await request(`${presets}/${replica.id}/rename`, { method: 'PUT', cookie, body: { name: 'Backup' } })).json())
      .toMatchObject({ presets: [{ id: replica.id, name: 'Backup' }, { id, name: 'Remote' }] });
    const local = await create(cookie, { enabled: false, provider: 'ollama', model: 'offline-model', keyId: null, minScore: null, name: 'Local' });
    const offline = await local.json() as WorldSearchSettingsState;
    const offlineId = offline.activePresetId;
    if (offlineId === null) throw new Error('Expected the local preset to be active.');
    expect(offlineId).not.toBe(id);
    expect(offline.presets).toContainEqual({ id: offlineId, name: 'Local', enabled: false, provider: 'ollama', model: 'offline-model',
      keyId: null, minScore: null, dimensions: null, revision: 0 });
    expect(await (await request(`${presets}/${id}/apply`, { method: 'PUT', cookie })).json()).toMatchObject({ activePresetId: id });
    expect((await request(`${presets}/${id}`, { method: 'DELETE', cookie, body: { revision: 0 } })).status).toBe(409);
    expect(await (await request(`${presets}/${id}`, { method: 'DELETE', cookie, body: { revision: 1 } })).json())
      .toMatchObject({ activePresetId: null, presets: [{ id: replica.id }, { id: offlineId }] });
    expect((await request(`/settings/connection/keys/openrouter/${key.id}`, { method: 'DELETE', cookie })).status).toBe(200);
    expect(await (await request(path, { cookie })).json()).toMatchObject({ presets: [{ id: replica.id, keyId: null, revision: 2 }, { id: offlineId }] });
    expect(probed).toBe(2);
  } finally {
    mock.mockRestore();
  }
});

test('chat status distinguishes missing presets and required provider keys', async () => {
  const cookie = createTestSession('chat-connection');
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const status = async () => (await request(`/chats/${chat.id}/status`, { cookie })).json() as Promise<ChatStatus>;
  expect((await status()).connectionIssue).toBe('missing_preset');

  const settings = { ...defaultConnectionSettings, model: 'demo-model' };
  expect((await request(`${connectionPath}/presets`, { method: 'POST', cookie, body: {
    name: 'Hosted', provider: 'openai', keyId: null, settings,
  } })).status).toBe(201);
  expect((await status()).connectionIssue).toBe('missing_key');

  expect((await request(`${connectionPath}/presets`, { method: 'POST', cookie, body: {
    name: 'Custom', provider: 'custom', keyId: null, settings: { ...settings, baseUrl: 'https://8.8.8.8/v1' },
  } })).status).toBe(201);
  expect((await status()).connectionIssue).toBeUndefined();
});

test('detects settings changed since the selected chat reply and checks world search availability', async () => {
  const cookie = createTestSession('chat-status-owner');
  const personaId = '1'.repeat(32);
  const selectPersona = (id: string | null) => request('/personas/active', { method: 'PUT', cookie, body: { id } });
  const instructions = (name: string, text: string) => request('/settings/instructions/presets', { method: 'POST', cookie, body: { name, text } });
  await request('/personas', { method: 'POST', cookie, body: { id: personaId, name: 'Ада', description: '', variables: [] } });
  expect((await selectPersona(personaId)).status).toBe(200);
  const presetId = await saveGenerationPreset(cookie, 'openai', 'chat-status-test-key', 'original-model');
  await instructions('Original', 'Original instruction');
  const realm = await (await request('/realms', { method: 'POST', cookie, body: {
    specVersion: '0.1.0', id: 'chat-status-world', title: 'Остров', base: 'Порт',
  } })).json() as SavedRealm;
  let chat = await (await request('/chats', { method: 'POST', cookie, body: { realmId: realm.id } })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const status = async () => (await request(`${path}/status`, { cookie })).json() as Promise<ChatStatus>;
  const save = async (body: Omit<ChatSnapshot, 'revision'>) => {
    const response = await request(path, { method: 'PUT', cookie, body: { ...body, revision: chat.revision } });
    expect(response.status).toBe(200);
    chat = await response.json() as SavedChat;
  };
  const prepare = async () => (await request(`/settings/instructions/active?chat=${chat.id}`, { cookie })).json() as Promise<ActiveChatInstruction>;
  expect((await status()).connectionIssue).toBeUndefined();
  expect(await status()).toMatchObject({ warnings: [], usesWorldSearch: false,
    instructions: { chatPresetId: null, active: [{ scope: 'default', name: 'Original' }] } });
  const prompt: ChatMessage = { id: 1, role: 'user', text: 'Я ищу гавань.', time: 1 };
  const first = await prepare();
  expect(first.replyContext).toMatchObject({ personaId });
  const original: ChatMessage = { id: 2, role: 'assistant', text: 'Слева виден порт.', time: 2,
    replyContext: { ...first.replyContext!, model: { provider: 'openai', model: 'original-model' } } };
  await save({ messages: [prompt, original] });
  expect((await status()).warnings).toEqual([]);

  await request('/settings/connection/presets', { method: 'POST', cookie, body: {
    name: 'New model', provider: 'openai', keyId: null, settings: { ...defaultConnectionSettings, model: 'new-model' },
  } });
  await selectPersona(null);
  await instructions('Changed', 'Changed instruction');
  const { warnings } = await status();
  expect(warnings).toMatchObject([
    { kind: 'model', previous: { model: 'original-model' }, current: { model: 'new-model' } },
    { kind: 'persona', previous: { id: personaId, name: 'Ада' }, current: null },
    { kind: 'instructions' },
  ]);
  const changed = await prepare();
  await save({ replaceId: original.id, messages: [prompt, { ...original, text: 'Порт справа.',
    replyContext: { ...changed.replyContext!, model: { provider: 'openai', model: 'new-model' } } }] });
  expect((await status()).warnings).toEqual([]);
  const selected = await request(`${path}/reply-variant`, { method: 'PUT', cookie, body: { revision: chat.revision, replyId: original.id, index: 0 } });
  expect(selected.status).toBe(200);
  chat = await selected.json() as SavedChat;
  expect((await status()).warnings).toEqual(warnings);

  await request('/settings/tools/searchWorld', { method: 'PUT', cookie, body: { enabled: true } });
  expect((await status()).usesWorldSearch).toBe(false);
  await save({ messages: chat.messages, gmMode: true });
  expect((await status()).usesWorldSearch).toBe(true);
  await save({ messages: chat.messages, gmMode: false });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  expect((await status()).usesWorldSearch).toBe(true);
  await request('/settings/tools/temporary-agent-tools', { method: 'PUT', cookie, body: { tools: ['getWorldEntries'] } });
  expect((await status()).usesWorldSearch).toBe(false);
});

test('lets a saved subagent inherit an owned ordinary chat world and search it', async () => {
  const cookie = createTestSession('ordinary-world-owner');
  const other = createTestSession('ordinary-world-other');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'ordinary-world-key');
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });
  const realm = await (await request('/realms', { method: 'POST', cookie, body: {
    specVersion: '0.1.0', id: 'ordinary-world', title: 'Остров', base: 'Город',
    lorebook: [{ id: 'harbour', title: 'Серая гавань', content: 'Гавань закрывается на ночь.' }],
  } })).json() as SavedRealm;
  const chat = await (await request('/chats', { method: 'POST', cookie, body: { realmId: realm.id } })).json() as SavedChat;
  expect(chat).toMatchObject({ gmMode: false, realmId: realm.id });
  const { id: agentId } = await (await request('/agents', { method: 'POST', cookie, body: {
    name: 'Либрарий', description: 'Ищет записи мира.', instructions: 'Ищи в мире {{ world().title }}.',
    tools: ['searchWorld', 'getWorldEntries'],
  } })).json() as SavedAgent;
  expect(agentId).toBeTruthy();
  const body = { agentId, chatId: chat.id, task: 'Когда закрывается гавань?' };
  const denied = await request('/llm/delegate', { method: 'POST', cookie: other, body });
  expect(denied.status).toBe(404);
  expect(await denied.json()).toEqual({ code: 'chat_not_found' });

  let round = 0;
  let providerAssertion: unknown;
  const mock = mockGeneration((_url, init) => {
    try {
      const { tools, messages } = JSON.parse(String(init?.body));
      expect(tools.map(({ function: { name } }: { function: { name: string } }) => name)).toEqual(['searchWorld', 'getWorldEntries']);
      expect(messages[0].content).toContain('Ищи в мире Остров.');
      if (round++ === 0) {
        return Response.json({ choices: [{ message: { tool_calls: [{ id: 'world-search', function: {
          name: 'searchWorld', arguments: '{"query":["Серая гавань"]}',
        } }] }, finish_reason: 'tool_calls' }] });
      }
      expect(JSON.parse(messages.at(-1).content).matches).toEqual([
        { ref: { entryId: 'harbour' }, title: 'Серая гавань', snippet: 'Гавань закрывается на ночь.' },
      ]);
      return Response.json({ choices: [{ message: { content: 'Гавань закрывается на ночь.' }, finish_reason: 'stop' }] });
    } catch (error) {
      providerAssertion = error;
      throw error;
    }
  });
  try {
    const result = await request('/llm/delegate', { method: 'POST', cookie, body });
    if (providerAssertion) throw providerAssertion;
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ result: { answer: 'Гавань закрывается на ночь.' }, toolCalls: [{ name: 'searchWorld' }] });
    expect(round).toBe(2);
  } finally {
    mock.mockRestore();
  }
});

test('resolves declared agent inputs in its instruction for each delegation', async () => {
  const cookie = createTestSession('named-agent-inputs');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'named-agent-inputs-key', 'gpt-4o', 4096);
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });
  const persona = { id: '1'.repeat(32), name: 'Путник', description: 'Путник прибыл утром.', variables: [] };
  const storedPersona = await request('/personas', { method: 'POST', cookie, body: persona });
  expect(storedPersona.status).toBe(201);
  const createdRealm = await request('/realms', { method: 'POST', cookie, body: {
    specVersion: '0.1.0', id: 'named-input-world', title: 'Гавань', base: 'Город',
    characters: [{ id: 'ira', title: 'Ира', content: '{{ char }} говорит тихо.' }, { id: 'leon', title: 'Леон', content: 'Леон шутит.' }],
    lorebook: [{ id: 'timeline', title: 'Хронология', content: 'Шторм начался утром.' }],
  } });
  expect(createdRealm.status).toBe(201);
  const world = await createdRealm.json() as SavedRealm;
  const chat = await (await request('/chats', { method: 'POST', cookie, body: { realmId: world.id } })).json() as SavedChat;
  const agentDraft: AgentDraft = {
    name: 'Отыгрыш', description: 'Отыгрывает указанных персонажей.', tools: ['getWorldEntries'], worldId: world.id,
    instructions: 'Играй {{ inputs.roles[0].title }}. {{ inputs.roles[0].content }}\n{{ inputs.player.description }}\n'
      + '{{ inputs.lore[0].content }}\nФокус: {{ inputs.options.focus }}.',
    inputs: [
      { name: 'roles', kind: 'characters', description: 'Персонажи для отыгрыша', required: true },
      { name: 'player', kind: 'persona', description: 'Персона игрока', required: true },
      { name: 'lore', kind: 'worldEntries', description: 'Записи сцены', required: true },
      { name: 'options', kind: 'json', description: 'Фокус ответа', required: true },
    ],
  };
  const createdAgent = await request('/agents', { method: 'POST', cookie, body: agentDraft });
  expect(createdAgent.status).toBe(201);
  const agent = await createdAgent.json() as SavedAgent;
  expect(agent.inputs).toEqual(agentDraft.inputs);
  expect(await (await request(`/agents/${agent.id}`, { cookie })).json()).toMatchObject({ inputs: agentDraft.inputs });
  const values = { roles: ['ira'], player: persona.id, lore: [{ entryId: 'timeline' }], options: { focus: '{{ agent.name }}' } };
  const preview = await request('/settings/instructions/preview', { method: 'POST', cookie, body: {
    agentName: agent.name, worldId: world.id, text: agentDraft.instructions, agentInputs: { definitions: agentDraft.inputs, values },
  } });
  expect(preview.status).toBe(200);
  const expected = 'Играй Ира. Ира говорит тихо.\nПутник прибыл утром.\nШторм начался утром.\nФокус: {{ agent.name }}.';
  expect(await preview.json()).toEqual({ text: expected });

  const upstream: { messages: { role: string; content: string }[]; tools: { function: { description: string } }[] }[] = [];
  const mock = mockGeneration((_url, init) => {
    upstream.push(JSON.parse(String(init?.body)));
    return Response.json({ choices: [{ message: { content: 'Ответ.' }, finish_reason: 'stop' }] });
  });
  const otherWorld = await (await request('/realms', { method: 'POST', cookie, body: {
    specVersion: '0.1.0', id: 'other-input-world', title: 'Рынок', base: 'Другой город',
    characters: [{ id: 'ira', title: 'Другая Ира', content: 'Чужая карточка.' }],
  } })).json() as SavedRealm;
  const otherChat = await (await request('/chats', { method: 'POST', cookie, body: { realmId: otherWorld.id } })).json() as SavedChat;
  const delegate = async (inputs: JsonObject, chatId = chat.id, worldRefs?: JsonObject[]) => (await (await request('/llm/delegate', { method: 'POST', cookie, body: {
    agentId: agent.id, name: 'У причала', chatId, task: 'Ответь игроку.', inputs, worldRefs,
  } })).json()) as DelegateTaskResult;
  try {
    expect((await request(generatePath, { method: 'POST', cookie, body: { messages: greeting, tools: toolDeclarations(['subagent']) } })).status).toBe(200);
    expect(upstream[0]?.tools[0]?.function.description).toContain(JSON.stringify(agentDraft.inputs));
    const first = await runToolCall({ type: 'toolCall', id: 'assign-role', name: 'subagent', arguments: {
      agentId: agent.id, name: 'У причала', task: 'Ответь игроку.', inputs: values,
    } }, ['subagent'], { signal: new AbortController().signal, id: 'assign-role', history: [],
      delegateTask: ({ inputs }) => delegate(inputs!) });
    expect(first.entry.result).toMatchObject({ answer: 'Ответ.' });
    expect(first.entry.arguments.inputs).toEqual(values);
    expect(upstream[1]?.messages[0]?.content).toContain(expected);
    expect(upstream[1]?.messages.at(-1)).toEqual({ role: 'user', content: 'Ответь игроку.' });
    expect(await delegate({ ...values, roles: ['leon'] })).toMatchObject({ result: { answer: 'Ответ.' } });
    expect(upstream[2]?.messages[0]?.content).toContain('Играй Леон. Леон шутит.');
    expect(await delegate(values, otherChat.id)).toMatchObject({ result: { answer: 'Ответ.' } });
    expect(upstream[3]?.messages[0]?.content).toContain(expected);
    expect(await delegate(values, otherChat.id, [{ entryId: 'ira', source: 'character' }])).toMatchObject({
      isError: true, result: expect.stringContaining('different world'),
    });
    expect(await delegate({ ...values, roles: ['missing'] })).toMatchObject({ isError: true, result: expect.stringContaining('missing references') });
    expect(await delegate({})).toMatchObject({ isError: true, result: 'Agent input "roles" is required.' });
    expect(upstream).toHaveLength(4);
  } finally {
    mock.mockRestore();
  }
});

test('attaches world refs to the first ordinary chat subagent request and accepts them in follow-ups', async () => {
  const cookie = createTestSession('ordinary-world-refs');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'ordinary-world-refs-key', 'gpt-4o', 4096);
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  await request('/settings/tools/subagent', { method: 'PUT', cookie, body: { enabled: true } });

  const loreRef = { entryId: 'ira' };
  const characterRef = { entryId: 'ira', source: 'character' };
  const sectionRef = { entryId: 'ira', sectionId: 'archive' };
  const loreText = 'Ира вернулась в гавань зимой.';
  const draft: Realm = {
    specVersion: '0.1.0', id: 'ordinary-refs', title: 'Остров', base: 'Город',
    lorebook: [{ id: 'ira', title: 'Возвращение', content: loreText },
      { id: 'oversized', title: 'Большая запись', content: 'Длинная запись из архива. '.repeat(2_000) }],
    characters: [{ id: 'ira', title: 'Ира', content: '{{ char }} знает дорогу.' }],
    sections: [{ id: 'archive', title: 'Архив', entries: [{ id: 'ira', title: 'Журнал', content: 'Маршрут отмечен на карте.' }] }],
    starts: [{ id: 'pier', title: 'Причал', greeting: 'На причале туман.', characterIds: ['ira'], loreEntryIds: ['ira'], sectionEntries: [sectionRef] }],
  };
  const addRealm = async (realm: Realm) => (await (await request('/realms', { method: 'POST', cookie, body: realm })).json()) as SavedRealm;
  const world = await addRealm(draft);
  const otherWorld = await addRealm({ ...draft, id: 'other-refs-world' });
  const chat = await (await request('/chats', { method: 'POST', cookie, body: { realmId: world.id } })).json() as SavedChat;
  const addAgent = async (tools: string[], worldId?: string) => (await (await request('/agents', { method: 'POST', cookie, body: {
    name: 'Либрарий', description: 'Проверяет записи.', instructions: 'Отвечай кратко.', tools, worldId,
  } })).json()) as SavedAgent;
  const agent = await addAgent(['getWorldEntries']);
  const wrongWorld = await addAgent(['getWorldEntries'], otherWorld.id);
  const withoutReading = await addAgent(['searchWorld']);

  const path = `/chats/${chat.id}`;
  const saved = await request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages: [
    ...chat.messages, { id: 2, role: 'user', text: 'Что известно об Ире?', time: 2 },
  ] } });
  expect(saved.status).toBe(200);
  const { revision } = await saved.json() as SavedChat;
  const replyPrompt = await request(`${path}/reply-prompt`, { method: 'POST', cookie, body: { revision } });
  expect(replyPrompt.status).toBe(200);
  const prompt = await replyPrompt.json() as ActiveChatInstruction;
  for (const ref of [loreRef, characterRef, sectionRef]) expect(prompt.text).toContain(JSON.stringify(ref));
  expect(prompt.text).not.toContain('oversized');

  const upstream: { role: string; content: string }[][] = [];
  const mock = mockGeneration((_url, init) => {
    upstream.push(JSON.parse(String(init?.body)).messages);
    return Response.json({ choices: [{ message: { content: 'Проверено.' }, finish_reason: 'stop' }] });
  });
  const delegate = (body: object, stream = false) => request('/llm/delegate', { method: 'POST', cookie, body: { chatId: chat.id, ...body },
    ...(stream && { headers: { Accept: 'text/event-stream' } }) });
  const latest = (index: number) => upstream[index]!.at(-1)!.content;
  const attachedEntries = (index: number) => JSON.parse(latest(index).split('\n').at(-1)!);
  const run = (id: string, task: string, worldRefs: JsonObject[], history: ChatToolCall[] = []) => runToolCall({
    type: 'toolCall', id, name: 'subagent', arguments: { agentId: agent.id, name: 'У причала', task, worldRefs },
  }, ['subagent'], { signal: new AbortController().signal, id, history, delegateTask: createSubagentBatch(history, async (input) => {
    const response = await delegate(input, true);
    expect(response.status).toBe(200);
    const output = await response.text();
    expect(output).not.toContain('World entries attached to this task');
    const done = output.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)))
      .find(({ type }) => type === 'done');
    return done.result as DelegateTaskResult;
  }) });

  try {
    const first = await run('first-refs', 'Проверь биографию.', [sectionRef, loreRef, characterRef, loreRef]);
    expect(first.entry.arguments.worldRefs).toEqual([sectionRef, loreRef, characterRef, loreRef]);
    expect(first.entry.result).toEqual({ answer: 'Проверено.', name: 'У причала' });
    expect(attachedEntries(0)).toEqual([
      { ref: sectionRef, title: 'Журнал', sectionTitle: 'Архив', content: 'Маршрут отмечен на карте.' },
      { ref: loreRef, title: 'Возвращение', content: loreText },
      { ref: characterRef, title: 'Ира', content: 'Ира знает дорогу.' },
    ]);
    await run('next-refs', 'Теперь проверь журнал.', [sectionRef], [first.entry]);
    expect(upstream[1]!.slice(1, -1)).toEqual([
      { role: 'user', content: 'Проверь биографию.' }, { role: 'assistant', content: 'Проверено.' },
    ]);
    expect(attachedEntries(1)).toEqual([{ ref: sectionRef, title: 'Журнал', sectionTitle: 'Архив', content: 'Маршрут отмечен на карте.' }]);

    const payload = { task: 'Проверь запись.', agentId: agent.id, worldRefs: [loreRef] };
    const invalid = await delegate({ ...payload, worldRefs: [{ ...characterRef, sectionId: 'archive' }] });
    expect(invalid.status).toBe(400);
    for (const [body, message] of [
      [{ ...payload, agentId: wrongWorld.id }, 'different world'],
      [{ ...payload, agentId: withoutReading.id }, 'getWorldEntries'],
      [{ ...payload, worldRefs: [{ entryId: 'missing' }] }, 'World entries not found: [{"entryId":"missing"}]'],
      [{ ...payload, worldRefs: [{ entryId: 'oversized' }] }, 'exceed the subagent context budget'],
    ] as const) {
      expect(await (await delegate(body)).json()).toEqual({ result: expect.stringContaining(message), isError: true });
    }
    expect(upstream).toHaveLength(2);
  } finally {
    mock.mockRestore();
  }
});

test('searches the GM world for short excerpts and lets its subagent read full entries', async () => {
  const cookie = createTestSession('world-lookup-owner');
  const presetId = await saveGenerationPreset(cookie, 'openai', 'world-lookup-key', 'gpt-4o', 4096);
  await request('/settings/tools/subagent-connection', { method: 'PUT', cookie, body: { presetId } });
  for (const tool of ['searchWorld', 'getWorldEntries', 'subagent']) {
    expect((await request(`/settings/tools/${tool}`, { method: 'PUT', cookie, body: { enabled: true } })).status).toBe(200);
  }

  const loreRef = { entryId: 'harbour' };
  const sectionRef = { sectionId: 'archive', entryId: 'harbour' };
  const missingRef = { entryId: 'elsewhere' };
  const loreText = 'Гавань закрывается на ночь.';
  const archiveText = `${'Обычные дела. '.repeat(45)}Контрабанда, карты. ${'Закрытая заметка. '.repeat(30)}Конец записи.`;
  const realm: Realm = {
    specVersion: '0.1.0', id: 'harbour-world', title: 'Остров', base: 'Город',
    lorebook: [{ id: loreRef.entryId, title: 'Серая гавань', content: loreText, tags: ['Старый рейд'] }],
    sections: [{ id: sectionRef.sectionId, title: 'Архив', entries: [{ id: sectionRef.entryId, title: 'Журнал', content: archiveText }] }],
  };
  const addRealm = async (draft: Realm) => {
    const response = await request('/realms', { method: 'POST', cookie, body: draft });
    expect(response.status).toBe(201);
    return await response.json() as SavedRealm;
  };
  const saved = await addRealm(realm);
  const byTag = await (await request(`/realms?q=${encodeURIComponent('старый рейд')}`, { cookie })).json() as RealmList;
  expect(byTag.items.map(({ id }) => id)).toEqual([saved.id]);
  await addRealm({ ...realm, id: 'another-world', lorebook: [{ id: missingRef.entryId, title: 'Контрабанда, карты', content: 'Другой мир.' }], sections: [] });
  const created = await (await request('/chats', { method: 'POST', cookie, body: { realmId: saved.id } })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const ready = await request(path, { method: 'PUT', cookie, body: { revision: created.revision, gmMode: true, messages: [
    { id: 1, role: 'user', text: 'Осматриваю причал.', time: 1 },
  ] } });
  expect(ready.status).toBe(200);
  const { revision } = await ready.json() as SavedChat;

  const toolNames = (tools: { function: { name: string } }[]) => tools.map(({ function: { name } }) => name);
  let gmRound = 0;
  let agentRound = 0;
  let providerAssertion: unknown;
  const mock = mockGeneration((_url, init) => {
    try {
      const { stream, tools, messages } = JSON.parse(String(init?.body));
      const last = messages.at(-1);
      if (!stream) {
        expect(toolNames(tools)).toEqual(['searchWorld', 'getWorldEntries']);
        if (agentRound++ === 0) {
          expect(JSON.parse(last.content.split('\n').at(-1))).toEqual([
            { ref: loreRef, title: 'Серая гавань', content: loreText },
            { ref: sectionRef, title: 'Журнал', sectionTitle: 'Архив', content: archiveText },
          ]);
          return Response.json({ choices: [{ message: { tool_calls: [{ id: 'read-world', function: {
            name: 'getWorldEntries', arguments: JSON.stringify({ refs: [sectionRef, loreRef, missingRef] }),
          } }] }, finish_reason: 'tool_calls' }] });
        }
        expect(JSON.parse(last.content)).toEqual({ entries: [
          { ref: sectionRef, title: 'Журнал', sectionTitle: 'Архив', content: archiveText },
          { ref: loreRef, title: 'Серая гавань', content: loreText },
        ], missing: [missingRef] });
        return Response.json({ choices: [{ message: { content: 'Проверено.' }, finish_reason: 'stop' }] });
      }
      expect(toolNames(tools)).toEqual(['searchWorld', 'getWorldEntries', 'subagent', 'publishScene']);
      switch (gmRound++) {
        case 0:
          return gmProviderStream('', [
            { name: 'searchWorld', arguments: { query: ['СЕРАЯ   ГАВАНЬ', 'контрабанда, карты'] } },
            { name: 'searchWorld', arguments: { query: ['Старый рейд'] } },
            { name: 'searchWorld', arguments: { query: 'гавань, карты' } },
          ]);
        case 1: {
          expect(JSON.parse(last.content).error).toContain('query array');
          expect(JSON.parse(messages.at(-2).content).matches).toEqual([{ ref: loreRef, title: 'Серая гавань', snippet: loreText }]);
          const { matches } = JSON.parse(messages.at(-3).content);
          expect(matches).toEqual([
            { ref: loreRef, title: 'Серая гавань', snippet: loreText },
            { ref: sectionRef, title: 'Журнал', sectionTitle: 'Архив', snippet: expect.stringContaining('Контрабанда, карты') },
          ]);
          expect(matches[1].snippet.length).toBeLessThan(300);
          expect(matches[1].snippet).not.toContain('Конец записи.');
          return gmProviderStream('', [{ name: 'subagent', arguments: { task: 'Сверь записи о гавани.', worldRefs: matches.map(({ ref }: { ref: object }) => ref) } }]);
        }
        case 2:
          expect(JSON.parse(last.content)).toEqual({ answer: 'Проверено.' });
          return gmProviderStream('', [{ name: 'publishScene', arguments: { text: 'В гавани туман.' } }]);
        default:
          throw new Error('Unexpected model request');
      }
    } catch (error) {
      providerAssertion = error;
      throw error;
    }
  });
  try {
    const result = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision } });
    if (providerAssertion) throw providerAssertion;
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ messages: [expect.any(Object), { role: 'assistant', text: 'В гавани туман.' }] });
    const log = db.query<{ turn_json: string }, []>('SELECT turn_json FROM chat_private_turns').get()!.turn_json;
    expect(log).toContain('getWorldEntries');
    expect(log).toContain('"worldRefs"');
    expect(log).not.toContain('Конец записи.');
  } finally {
    mock.mockRestore();
  }
});

test('publishes only the player scene and can retrieve a private roll in a later GM turn', async () => {
  const cookie = createTestSession('gm-owner');
  const other = createTestSession('gm-other');
  await saveGenerationPreset(cookie, 'openai', 'gm-test-key');
  for (const tool of ['roll_dice', 'getRollDetails', 'scratchpad']) {
    expect((await request(`/settings/tools/${tool}`, { method: 'PUT', cookie, body: { enabled: true } })).status).toBe(200);
  }
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const save = async (body: ChatSnapshot) => {
    const response = await request(path, { method: 'PUT', cookie, body });
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };
  const reply = (chat: SavedChat, owner = cookie) =>
    request(`${path}/gm-reply`, { method: 'POST', cookie: owner, body: { revision: chat.revision } });
  expect(created.gmMode).toBe(false);
  expect((await reply(created)).status).toBe(409);
  const ready = await save({ revision: created.revision, gmMode: true, messages: [
    { id: 1, role: 'user', text: 'Осматриваю ворота', time: 1 },
  ] });
  expect((await reply(ready, other)).status).toBe(404);

  let round = 0;
  let rollId = '';
  const workingNote = 'Стражник откроет боковой проход после полуночи.';
  let providerAssertion: unknown;
  function respond(init?: RequestInit) {
    const body = JSON.parse(String(init?.body));
    expect(body.stream).toBe(true);
    expect(body.tools.map(({ function: { name } }: { function: { name: string } }) => name))
      .toEqual(['roll_dice', 'getRollDetails', 'scratchpad', 'publishScene']);
    const last = body.messages.at(-1);
    switch (round++) {
      case 0:
        return gmProviderStream('Закрытая подготовка', [
          { name: 'roll_dice', arguments: { rolls: { hiddenGateCheck: 'd6' }, purpose: 'Стражник подкуплен' } },
          { name: 'scratchpad', arguments: { text: workingNote } },
          { name: 'publishScene', arguments: { text: 'Преждевременная сцена' } },
        ]);
      case 1: {
        expect(last).toMatchObject({ role: 'tool', tool_call_id: 'call_2', content: expect.stringContaining('by itself') });
        expect(JSON.parse(body.messages.at(-2).content)).toEqual({ recorded: true });
        const result = JSON.parse(body.messages.at(-3).content);
        rollId = result.rollId;
        expect(rollId).toMatch(/^gm_/);
        expect(typeof result.values.hiddenGateCheck).toBe('number');
        expect(result.details).toBeUndefined();
        return gmProviderStream('Закрытая оценка', [{ name: 'publishScene', arguments: {
          text: 'Ворота приоткрыты.', notes: `Засада у ворот. Проверка ${rollId}.`,
        } }]);
      }
      case 2:
        expect(JSON.stringify(body.messages)).toContain(`Засада у ворот. Проверка ${rollId}.`);
        expect(JSON.stringify(body.messages)).toContain(workingNote);
        expect(JSON.stringify(body.messages)).not.toContain('Закрытая подготовка');
        expect(last).toEqual({ role: 'user', content: 'Заглядываю внутрь' });
        return gmProviderStream('', [{ name: 'getRollDetails', arguments: { rollIds: [rollId] } }]);
      case 3:
        expect(JSON.parse(last.content)).toMatchObject({ rolls: [
          { rollId, tool: 'roll_dice', result: { values: { hiddenGateCheck: expect.any(Number) }, details: expect.any(Array) } },
        ] });
        return gmProviderStream('', [{ name: 'publishScene', arguments: { text: 'Внутри темно.' } }]);
      default:
        throw new Error('Unexpected model request');
    }
  }
  const mock = mockGeneration((_url, init) => {
    try {
      return respond(init);
    } catch (error) {
      providerAssertion = error;
      throw error;
    }
  });
  try {
    const result = await reply(ready);
    if (providerAssertion) throw providerAssertion;
    expect(result.status).toBe(200);
    expect(result.headers.get('Content-Type')).toContain('application/json');
    const scene = await result.json() as SavedChat;
    expect(scene).toEqual({
      ...ready, revision: ready.revision + 1, updatedAt: expect.any(Number),
      activity: [{ promptId: 1, entries: [
        expect.objectContaining({ kind: 'model', status: 'completed' }),
        expect.objectContaining({ kind: 'model', status: 'completed' }),
      ] }],
      messages: [
        ...ready.messages, { id: 2, role: 'assistant', text: 'Ворота приоткрыты.', time: expect.any(Number),
          replyContext: { personaId: null, instructionVersion: null, model: { provider: 'openai', model: 'test-model' } } },
      ],
    });
    expect(await (await request(path, { cookie })).json()).toEqual(scene);
    const privateLog = db.query<{ turn_json: string }, []>('SELECT turn_json FROM chat_private_turns').get()!.turn_json;
    for (const secret of ['Закрытая подготовка', 'Закрытая оценка', 'Стражник подкуплен', 'hiddenGateCheck', 'Засада у ворот', workingNote]) {
      expect(privateLog).toContain(secret);
      expect(JSON.stringify(scene)).not.toContain(secret);
    }
    expect((await reply(ready)).status).toBe(409);

    const off = await save({ revision: scene.revision, messages: scene.messages, gmMode: false });
    expect(await (await request(path, { cookie })).json()).toEqual({ ...off, activity: scene.activity });
    expect((await reply(off)).status).toBe(409);
    const next = await save({ revision: off.revision, gmMode: true, messages: [
      ...off.messages, { id: 3, role: 'user', text: 'Заглядываю внутрь', time: 3 },
    ] });
    const followUp = await reply(next);
    if (providerAssertion) throw providerAssertion;
    expect(followUp.status).toBe(200);
    const secondScene = await followUp.json() as SavedChat;
    expect(JSON.stringify(secondScene)).not.toContain(workingNote);
    expect(secondScene.messages.at(-1)).toEqual({ id: 4, role: 'assistant', text: 'Внутри темно.', time: expect.any(Number),
      replyContext: { personaId: null, instructionVersion: null, model: { provider: 'openai', model: 'test-model' } } });
    expect(await (await request(path, { cookie })).json()).toEqual(secondScene);
    expect(round).toBe(4);
  } finally {
    mock.mockRestore();
  }
});

test('keeps chat reply variants in order and restores their tools and activity', async () => {
  const cookie = createTestSession('variants-owner');
  const other = createTestSession('variants-other');
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const prompt: ChatMessage = { id: 1, role: 'user', text: 'Что у двери?', time: 1 };
  const original: ChatMessage = { id: 4, role: 'assistant', text: 'Горит лампа.', time: 2, edited: true,
    toolCalls: [{ id: 'original_call', name: 'test_echo', arguments: { message: 'лампа' }, result: 'лампа' }] };
  const second: ChatMessage = { id: 2, role: 'assistant', text: 'Висит фонарь.', time: 3 };
  const third: ChatMessage = { id: 2, role: 'assistant', text: 'Стоит свеча.', time: 4 };
  const activity = (message: ChatMessage): ChatActivityTurn => ({
    promptId: prompt.id,
    entries: [{ id: '1', kind: 'model', status: 'completed', time: message.time, details: { text: message.text } }],
  });
  const save = (chat: SavedChat, messages: ChatMessage[], extra?: Partial<Pick<ChatSnapshot, 'activity' | 'replaceId'>>) =>
    request(path, { method: 'PUT', cookie, body: { revision: chat.revision, messages, ...extra } });
  const select = (chat: SavedChat, index: number, owner = cookie) => request(`${path}/reply-variant`, {
    method: 'PUT', cookie: owner, body: { revision: chat.revision, replyId: second.id, index },
  });
  const ok = async (response: Response) => {
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };

  const initial = await ok(await save(created, [prompt, original], { activity: activity(original) }));
  const replacement = { replaceId: original.id, activity: activity(second) };
  const regenerated = await ok(await save(initial, [prompt, second], replacement));
  expect(regenerated.replyVariants).toEqual({ 2: { index: 1, total: 2 } });
  expect(await ok(await save(initial, [prompt, second], replacement))).toEqual(regenerated);
  expect((await select(regenerated, 0, other)).status).toBe(404);
  expect((await select(regenerated, 2)).status).toBe(409);
  const restored = await ok(await select(regenerated, 0));
  const restoredOriginal = { ...original, id: second.id };
  expect(restored.messages).toEqual([prompt, restoredOriginal]);
  expect(restored.activity).toEqual([activity(original)]);
  expect(restored.replyVariants).toEqual({ 2: { index: 0, total: 2 } });
  expect(await ok(await select(regenerated, 0))).toEqual(restored);

  const regeneratedAgain = await ok(await save(restored, [prompt, third], { replaceId: second.id, activity: activity(third) }));
  expect(regeneratedAgain.replyVariants).toEqual({ 2: { index: 2, total: 3 } });
  const followUp: ChatMessage = { id: 3, role: 'user', text: 'Захожу.', time: 5 };
  const continued = await ok(await save(regeneratedAgain, [...regeneratedAgain.messages, followUp]));
  expect((await save(continued, [prompt, third, followUp], { replaceId: second.id })).status).toBe(409);
  const middle = await ok(await select(continued, 1));
  expect(middle.messages).toEqual([prompt, second, followUp]);
  expect(middle.activity).toEqual([activity(second)]);
  expect(middle.replyVariants).toEqual({ 2: { index: 1, total: 3 } });
  expect(await ok(await request(path, { cookie }))).toEqual(middle);

  const orphan = await ok(await save(middle, [second, followUp]));
  const selectedOrphan = await ok(await select(orphan, 0));
  expect(selectedOrphan.messages).toEqual([restoredOriginal, followUp]);
  expect(selectedOrphan.activity).toBeUndefined();
  const deleted = await ok(await save(selectedOrphan, [followUp]));
  expect(deleted.replyVariants).toBeUndefined();
  expect((await select(deleted, 1)).status).toBe(409);
});

test('regenerates only the latest GM reply and restores its instructions and private notes when switching variants', async () => {
  const cookie = createTestSession('gm-regenerate-owner');
  await saveGenerationPreset(cookie, 'openai', 'gm-regenerate-test-key');
  const created = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${created.id}`;
  const save = async (chat: SavedChat, messages: SavedChat['messages']) => {
    const response = await request(path, { method: 'PUT', cookie, body: { revision: chat.revision, gmMode: true, messages } });
    expect(response.status).toBe(200);
    return await response.json() as SavedChat;
  };
  const reply = (chat: SavedChat, replaceId?: number) =>
    request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: chat.revision, replaceId } });
  const readNotes = () => db.query<{ turn_json: string }, []>('SELECT turn_json FROM chat_private_turns ORDER BY reply_id').all()
    .map(({ turn_json }) => JSON.parse(turn_json).notes);
  const useInstruction = (name: string, text: string) => request('/settings/instructions/presets', {
    method: 'POST', cookie, body: { name, text },
  });
  const instructionLog = (chat: SavedChat) => chat.activity?.map(({ promptId, entries }) => ({
    promptId, entries: entries.filter(({ kind }) => kind === 'instruction').map(({ kind, details }) => ({ kind, details })),
  }));
  const originalInstruction = 'Описывай звуки.';
  const replacementInstruction = 'Делай описания короткими.';
  const logged = (promptId: number, instruction: string) => ({
    promptId, entries: [{ kind: 'instruction' as const, details: { instruction, systemOnly: true } }],
  });
  expect((await useInstruction('Подробности', originalInstruction)).status).toBe(201);
  let scene: { text: string; notes: string } | undefined = { text: 'Видна дверь.', notes: 'Ключ лежит в кармане.' };
  const histories: string[] = [];
  const mock = mockGeneration((_url, init) => {
    histories.push(JSON.stringify(JSON.parse(String(init?.body)).messages));
    return scene ? gmProviderStream('', [{ name: 'publishScene', arguments: scene }]) : gmProviderStream('Неопубликованная сцена');
  });
  try {
    const firstPrompt = await save(created, [{ id: 1, role: 'user', text: 'Осматриваюсь.', time: 1 }]);
    const first = await reply(firstPrompt);
    expect(first.status).toBe(200);
    const firstScene = await first.json() as SavedChat;
    const nextPrompt = await save(firstScene, [...firstScene.messages, { id: 3, role: 'user', text: 'Прислушиваюсь.', time: 3 }]);
    scene = { text: 'Слышны шаги.', notes: 'По коридору идёт сторож.' };
    const next = await reply(nextPrompt);
    expect(next.status).toBe(200);
    const saved = await next.json() as SavedChat;
    expect(instructionLog(saved)).toEqual([logged(1, originalInstruction), logged(3, originalInstruction)]);
    expect((await reply(saved, 2)).status).toBe(409);
    expect((await reply(nextPrompt, 4)).status).toBe(409);
    expect(histories).toHaveLength(2);

    scene = undefined;
    expect((await reply(saved, 4)).status).toBe(422);
    expect(await (await request(path, { cookie })).json()).toEqual(saved);
    expect(readNotes()).toEqual(['Ключ лежит в кармане.', 'По коридору идёт сторож.']);

    scene = { text: 'Слышен скрип.', notes: 'Окно открыто.' };
    expect((await useInstruction('Кратко', replacementInstruction)).status).toBe(201);
    const replacement = await reply(saved, 4);
    expect(replacement.status).toBe(200);
    const regenerated = await replacement.json() as SavedChat;
    expect(regenerated.revision).toBe(saved.revision + 1);
    expect(regenerated.messages).toEqual([...saved.messages.slice(0, -1), {
      id: 4, role: 'assistant', text: 'Слышен скрип.', time: expect.any(Number),
      replyContext: { personaId: null, instructionVersion: expect.any(String), model: { provider: 'openai', model: 'test-model' } },
    }]);
    expect(histories.at(-1)).toContain('Ключ лежит в кармане.');
    expect(histories.at(-1)).toContain('Прислушиваюсь.');
    expect(histories.at(-1)).not.toContain('Слышны шаги.');
    expect(histories.at(-1)).not.toContain('По коридору идёт сторож.');
    expect(histories.at(-1)).toContain(replacementInstruction);
    expect(instructionLog(regenerated)).toEqual([logged(1, originalInstruction), logged(3, replacementInstruction)]);
    expect(readNotes()).toEqual(['Ключ лежит в кармане.', 'Окно открыто.']);
    expect(await (await request(path, { cookie })).json()).toEqual(regenerated);
    expect(regenerated.replyVariants).toEqual({ 4: { index: 1, total: 2 } });

    const restored = await request(`${path}/reply-variant`, {
      method: 'PUT', cookie, body: { revision: regenerated.revision, replyId: 4, index: 0 },
    });
    expect(restored.status).toBe(200);
    const restoredChat = await restored.json() as SavedChat;
    expect(restoredChat).toMatchObject({ messages: saved.messages, replyVariants: { 4: { index: 0, total: 2 } } });
    expect(instructionLog(restoredChat)).toEqual(instructionLog(saved));
    expect(readNotes()).toEqual(['Ключ лежит в кармане.', 'По коридору идёт сторож.']);

    const copyId = '9'.repeat(32);
    const copyResponse = await request(`${path}/copy`, { method: 'POST', cookie, body: { id: copyId } });
    expect(copyResponse.status).toBe(201);
    expect(await copyResponse.json()).toMatchObject({ lastMessage: 'Слышны шаги.' });
    const copyPath = `/chats/${copyId}`;
    const copy = await (await request(copyPath, { cookie })).json() as SavedChat;
    expect(copy).toMatchObject({ gmMode: true, revision: 0, messages: restoredChat.messages,
      activity: restoredChat.activity, replyVariants: restoredChat.replyVariants });
    expect(JSON.stringify(copy)).not.toContain('По коридору идёт сторож.');

    const copyVariant = await request(`${copyPath}/reply-variant`, { method: 'PUT', cookie, body: { revision: 0, replyId: 4, index: 1 } });
    expect(copyVariant.status).toBe(200);
    const variant = await copyVariant.json() as SavedChat;
    expect(instructionLog(variant)).toEqual(instructionLog(regenerated));
    const copiedPrivate = db.query<{ turn_json: string }, [string, number]>('SELECT turn_json FROM chat_private_turns WHERE chat_id = ? AND reply_id = ?');
    expect(JSON.parse(copiedPrivate.get(copyId, 4)!.turn_json).notes).toBe('Окно открыто.');
    expect(JSON.parse(copiedPrivate.get(restoredChat.id, 4)!.turn_json).notes).toBe('По коридору идёт сторож.');
    expect(await (await request(path, { cookie })).json()).toEqual(restoredChat);
  } finally {
    mock.mockRestore();
  }
});

test.each(['openai', 'anthropic'] as const)('never exposes unpublished GM text with %s', async (provider) => {
  const username = `gm-no-scene-${provider}`;
  const cookie = createTestSession(username);
  await saveGenerationPreset(cookie, provider, 'gm-test-key', provider === 'anthropic' ? 'claude-sonnet-5-5' : undefined);
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const path = `/chats/${chat.id}`;
  const saved = await (await request(path, { method: 'PUT', cookie, body: {
    revision: chat.revision, gmMode: true, messages: [{ id: 1, role: 'user', text: 'Открываю дверь', time: 1 }],
  } })).json() as SavedChat;
  const choices: unknown[] = [];
  const mock = mockGeneration((url, init) => {
    if (url.pathname === '/v1/messages/count_tokens') return Response.json({ input_tokens: 12 });
    const body = JSON.parse(String(init?.body));
    choices.push(body.tool_choice);
    if (provider === 'anthropic') {
      if (choices.length === 2) expect(body.tools.map((tool: { name: string }) => tool.name)).toEqual(['publishScene']);
      const frames = [
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Тайный текст, который нельзя показать.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
        { type: 'message_stop' },
      ];
      return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return gmProviderStream('Тайный текст, который нельзя показать.');
  });
  try {
    const reply = await request(`${path}/gm-reply`, { method: 'POST', cookie, body: { revision: saved.revision } });
    expect(reply.status).toBe(422);
    expect(await reply.json()).toEqual({ code: 'gm_scene_unpublished' });
    expect(choices).toEqual(provider === 'anthropic' ? [{ type: 'auto' }, { type: 'auto' }]
      : ['auto', { type: 'function', function: { name: 'publishScene' } }]);
    expect(await (await request(path, { cookie })).json()).toEqual(saved);
    expect(db.query('SELECT * FROM chat_private_turns').all()).toEqual([]);
  } finally {
    mock.mockRestore();
  }
});

test('uses the selected OpenRouter model endpoint without provider fallbacks', async () => {
  const cookie = createTestSession('route-owner');
  const { id: keyId } = await (await addKey(cookie, 'openrouter', 'Routing key', 'route-test-key')).json() as ProviderKey;
  const model = 'author/selected:free';
  const tag = 'provider/turbo';
  const supportedParameters = ['reasoning', 'min_p', 'top_a', 'frequency_penalty', 'seed'];
  const options = { reasoningEffort: 'high', minP: 0.05, topA: 0, frequencyPenalty: -0.2, seed: 0 } as const;
  const paths: string[] = [];
  const mock = mockGeneration((url, init) => {
    paths.push(url.pathname);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer route-test-key');
    if (init?.method !== 'POST') return Response.json({ data: { endpoints: [
      { tag, provider_name: 'Provider', supported_parameters: supportedParameters }, { tag: '../invalid', provider_name: 'Invalid' },
    ] } });
    expect(JSON.parse(String(init.body))).toMatchObject({
      model, provider: { only: [tag], allow_fallbacks: false },
      reasoning: { effort: 'high' }, min_p: 0.05, top_a: 0, frequency_penalty: -0.2, seed: 0,
    });
    return Response.json({ choices: [{ message: { content: 'Ответ' }, finish_reason: 'stop' }] });
  });
  try {
    const catalog = await request(`${connectionPath}/openrouter/endpoints`, { method: 'POST', cookie, body: { model, keyId } });
    expect(await catalog.json()).toEqual({ endpoints: [{ tag, name: 'Provider', supportedParameters }] });
    const saved = await request(`${connectionPath}/presets`, { method: 'POST', cookie, body: {
      name: 'OpenRouter', provider: 'openrouter', keyId, settings: { ...defaultConnectionSettings, ...options, model, openrouterProvider: tag },
    } });
    expect(saved.status).toBe(201);
    expect((await saved.json() as ConnectionState).presets[0]).toMatchObject(options);
    expect((await request(generatePath, { method: 'POST', cookie, body: { messages: greeting } })).status).toBe(200);
    expect(paths).toEqual(['/api/v1/models/author/selected%3Afree/endpoints', '/api/v1/chat/completions']);
  } finally {
    mock.mockRestore();
  }
});

test('supports an OpenAI-compatible custom base URL without a key and blocks unapproved private addresses', async () => {
  const cookie = createTestSession('custom-owner');
  const preset = (baseUrl: string) => request(`${connectionPath}/presets`, { method: 'POST', cookie, body: {
    name: baseUrl, provider: 'custom', keyId: null,
    settings: { ...defaultConnectionSettings, model: 'local-model', responseTokens: 256, baseUrl },
  } });
  const generate = () => request(generatePath, { method: 'POST', cookie, body: { messages: greeting, stream: true } });
  const models = (baseUrl: string) => request(`${connectionPath}/models`, { method: 'POST', cookie, body: { provider: 'custom', keyId: '', baseUrl } });
  expect((await preset('file:///model')).status).toBe(400);
  for (const url of ['http://127.0.0.1:1234/v1', 'http://[::ffff:127.0.0.1]:1234/v1']) {
    expect((await preset(url)).status).toBe(201);
    expect(await (await generate()).json()).toEqual({ code: 'custom_api_address_blocked' });
    expect(await (await models(url)).json()).toEqual({ code: 'custom_api_address_blocked' });
  }

  const url = 'https://8.8.8.8/v1/chat/completions';
  const stored = await preset(url);
  expect((await stored.json() as ConnectionState).presets).toContainEqual(expect.objectContaining({
    baseUrl: 'https://8.8.8.8/v1/', provider: 'custom', keyId: null,
  }));
  const paths: string[] = [];
  const mocked = mockGeneration((url, init) => {
    paths.push(url.pathname);
    expect(new Headers(init?.headers).get('Authorization')).toBeNull();
    expect(init?.redirect).toBe('error');
    if (init?.method !== 'POST') return Response.json({ data: [{ id: 'local-model' }] });
    expect(JSON.parse(String(init.body))).toEqual({ model: 'local-model', messages: greeting, stream: true, max_tokens: 256 });
    return new Response('data: {"choices":[{"delta":{"content":"Ответ"},"finish_reason":"stop"}]}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    });
  });
  try {
    expect(await (await models(url)).json()).toEqual({ models: [{ id: 'local-model' }] });
    expect(await (await generate()).text()).toContain('"type":"done"');
    expect(paths).toEqual(['/v1/models', '/v1/chat/completions']);
  } finally {
    mocked.mockRestore();
  }
});

test('uses Custom API keys only for their confirmed origin and keeps legacy secrets through confirmation', async () => {
  const username = 'custom-key-owner';
  const owner = accounts.createUser(username, await Bun.password.hash(password, { algorithm: 'argon2id', memoryCost: 8192, timeCost: 1 }))!;
  const cookie = issueTestSession(username);
  const origin = 'https://8.8.8.8';
  const apiKey = 'custom-key-fixture';
  const name = 'Test connection key';
  const baseUrl = origin + '/v1';
  const otherOrigin = origin + ':8443';
  const add = (address?: string) => request(`${connectionPath}/keys/custom`, {
    method: 'POST', cookie, body: { name, apiKey, origin: address },
  });
  expect((await add()).status).toBe(400);
  const created = await add(origin + '/v2');
  expect(created.status).toBe(201);
  const key = await created.json() as ProviderKey;
  expect(key).toEqual({ id: expect.any(String), name, provider: 'custom', origin });
  const presetPath = `${connectionPath}/presets`;
  const settings = { ...defaultConnectionSettings, model: 'local-model', baseUrl };
  const save = (url: string) => request(presetPath, { method: 'POST', cookie, body: {
    provider: 'custom', name: 'Custom connection', keyId: key.id, settings: { ...settings, baseUrl: url },
  } });
  expect(await (await save(otherOrigin)).json()).toEqual({ code: 'custom_api_key_origin_mismatch' });
  const saved = await save(baseUrl);
  expect(saved.status).toBe(201);
  const { activePresetId } = await saved.json() as ConnectionState;
  const confirm = (address: string, currentPassword?: string) => request(`${connectionPath}/keys/custom/${key.id}/origin`, {
    method: 'PUT', cookie, body: { origin: address, currentPassword },
  });
  const models = (url: string) => request(`${connectionPath}/models`, {
    method: 'POST', cookie, body: { provider: 'custom', keyId: key.id, baseUrl: url },
  });
  const generate = () => request(generatePath, { method: 'POST', cookie, body: { messages: greeting } });
  const chat = await (await request('/chats', { method: 'POST', cookie })).json() as SavedChat;
  const count = () => request(`/chats/${chat.id}/token-count`, { method: 'POST', cookie, body: { revision: chat.revision, draft: 'Test' } });
  const encrypted = () => db.query<{ value: Uint8Array }, [number, string]>('SELECT encrypted_value AS value FROM secrets WHERE user_id = ? AND id = ?')
    .get(owner.id, key.id)?.value;
  const originalValue = encrypted();
  expect(originalValue).toBeDefined();
  const calls: string[] = [];
  const upstream = mockGeneration((url, init) => {
    expect(url.origin).toBe(origin);
    expect(new Headers(init?.headers).get('Authorization')).toBe(`Bearer ${apiKey}`);
    calls.push(url.pathname);
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'local-model' }] });
    if (url.pathname.endsWith('/tokenize')) return Response.json({ count: 7 });
    return Response.json({ choices: [{ message: { role: 'assistant', content: 'Test reply' }, finish_reason: 'stop' }] });
  });
  try {
    // Recreate the unconfirmed metadata of a key carried over from the previous schema.
    db.run('UPDATE provider_keys SET custom_origin = NULL WHERE id = ?', [key.id]);
    expect(await (await models(baseUrl)).json()).toEqual({ code: 'custom_api_key_origin_required' });
    expect(await (await generate()).json()).toEqual({ code: 'custom_api_key_origin_required' });
    expect(await (await count()).json()).toEqual({ kind: 'unavailable' });
    expect(calls).toHaveLength(0);
    expect(await (await confirm(origin)).json()).toEqual({ code: 'current_password_invalid', field: 'currentPassword' });
    expect(await (await confirm(origin, 'invalid-password')).json()).toEqual({ code: 'current_password_invalid', field: 'currentPassword' });
    const confirmed = await confirm(origin + '/v2', password);
    expect(confirmed.status).toBe(200);
    const metadata = await confirmed.json() as ConnectionState;
    expect(metadata.keys).toEqual([key]);
    expect(metadata.presets).toContainEqual(expect.objectContaining({ id: activePresetId, keyId: key.id }));
    expect(encrypted()).toEqual(originalValue);
    expect((await confirm(origin, password)).status).toBe(200);
    expect((await confirm(otherOrigin, password)).status).toBe(409);
    expect(await (await models(otherOrigin)).json()).toEqual({ code: 'custom_api_key_origin_mismatch' });
    expect(calls).toHaveLength(0);

    expect(await (await models(origin + '/v2')).json()).toEqual({ models: [{ id: 'local-model' }] });
    expect((await generate()).status).toBe(200);
    expect(await (await count()).json()).toMatchObject({ kind: 'provider', inputTokens: 7 });
    expect(calls).toEqual(['/v2/models', '/v1/chat/completions', '/tokenize']);

    // An older preset can still reference a formerly shared key with a different address.
    db.run('UPDATE connection_presets SET settings_json = ? WHERE user_id = ? AND id = ?',
      [JSON.stringify({ ...settings, baseUrl: otherOrigin }), owner.id, activePresetId]);
    calls.length = 0;
    expect(await (await generate()).json()).toEqual({ code: 'custom_api_key_origin_mismatch' });
    expect(await (await count()).json()).toEqual({ kind: 'unavailable' });
    expect(calls).toHaveLength(0);
  } finally {
    upstream.mockRestore();
  }
});

test('generates JSON with the active or selected owned preset and applies per-request parameters', async () => {
  const cookie = createTestSession('llm-owner');
  const other = createTestSession('llm-other');
  const body: LlmRequest = { messages: greeting, parameters: { temperature: null, responseTokens: 80, topP: 0 } };
  const post = (cookie?: string, content = body) => request(generatePath, { method: 'POST', cookie, body: content });
  expect((await post()).status).toBe(401);
  expect(await (await post(cookie)).json()).toMatchObject({ code: 'missing_preset' });

  const apiKey = 'key-for-generation-test';
  const openai = await saveGenerationPreset(cookie, 'openai', apiKey);
  const openrouter = await saveGenerationPreset(cookie, 'openrouter', apiKey);
  const upstream: { url: string; authorization: string | null; body: object; redirect?: RequestInit['redirect'] }[] = [];
  const mock = mockGeneration((url, init) => {
    upstream.push({
      url: url.href, authorization: new Headers(init?.headers).get('Authorization'),
      body: JSON.parse(String(init?.body)), redirect: init?.redirect,
    });
    return Response.json({
      choices: [{ message: { role: 'assistant', content: 'Привет!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
    });
  });
  try {
    expect(await (await post(other, { ...body, presetId: openai })).json()).toMatchObject({ code: 'missing_preset' });
    expect((await post(cookie, { ...body, presetId: openai, parameters: { topK: 2 } })).status).toBe(400);
    expect((await post(cookie, { ...body, parameters: { frequencyPenalty: -2.1 } })).status).toBe(400);
    expect((await post(cookie, { ...body, parameters: { seed: 2.5 } })).status).toBe(400);
    expect((await post(cookie, { ...body, messages: [...greeting, { role: 'tool', callId: 'unmatched', content: 'bad' }] })).status).toBe(400);
    const invalidUrl = { ...body, baseUrl: 'http://127.0.0.1' };
    expect((await post(cookie, invalidUrl)).status).toBe(400);
    expect(upstream).toHaveLength(0);

    const active = await post(cookie);
    expect(active.status).toBe(200);
    expect(await active.json()).toEqual({
      presetId: openrouter, provider: 'openrouter', model: 'test-model',
      message: { role: 'assistant', parts: [{ type: 'text', text: 'Привет!' }] },
      finishReason: 'stop', providerFinishReason: 'stop', usage: { inputTokens: 15, outputTokens: 4, totalTokens: 19 },
      contextTokens: 12, contextLimitExceeded: true,
    });
    expect(await (await post(cookie, { ...body, presetId: openai })).json()).toMatchObject({ presetId: openai, provider: 'openai' });
    expect(upstream.map(({ url }) => url)).toEqual(['https://openrouter.ai/api/v1/chat/completions', 'https://api.openai.com/v1/chat/completions']);
    for (const call of upstream) {
      expect(call.authorization).toBe(`Bearer ${apiKey}`);
      expect(call.redirect).toBe('error');
      expect(call.body).toEqual({ model: 'test-model', messages: greeting, stream: false, max_completion_tokens: 80, top_p: 0 });
    }
  } finally {
    mock.mockRestore();
  }
});

test('streams OpenRouter text and reasoning separately and replays tool calls', async () => {
  const cookie = createTestSession('stream-owner');
  await saveGenerationPreset(cookie, 'openrouter', 'stream-key');
  const tools = [{ name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }];
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const downstream = new AbortController();
  let continuation: unknown;
  const mock = mockGeneration((_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.stream) {
      expect(body.tool_choice).toEqual({ type: 'function', function: { name: 'weather' } });
      return new Response(readable, { headers: { 'Content-Type': 'text/event-stream' } });
    }
    continuation = body.messages;
    return Response.json({ choices: [{ message: { content: '18 °C' }, finish_reason: 'stop' }] });
  });
  try {
    const response = fetch(`${baseUrl}${generatePath}`, {
      method: 'POST', signal: downstream.signal,
      headers: { Cookie: cookie, 'X-Kuroko-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: greeting, tools, toolChoice: { name: 'weather' }, stream: true }),
    });
    const first = encoder.encode(': ping\r\ndata: {"choices":[\r\ndata: {"delta":{"content":"Привет"}}]}\r\n\r\n');
    const firstText = first.findIndex((byte) => byte > 127);
    const firstWrites = (async () => {
      await writer.write(first.subarray(0, firstText + 1));
      await writer.write(first.subarray(firstText + 1, -1));
      await writer.write(first.subarray(-1));
    })();
    const streamed = await response;
    expect(streamed.headers.get('Content-Type')).toContain('text/event-stream');
    const reader = streamed.body!.getReader();
    const firstEvent = new TextDecoder().decode((await reader.read()).value);
    expect(firstEvent).toContain('event: text_delta');
    expect(firstEvent).toContain('Привет');
    await firstWrites;
    const chunks = [
      { choices: [{ delta: { reasoning: 'a', tool_calls: [{ index: 0, id: 'call_1', function: { name: 'weather', arguments: '{"city":' } }],
        reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'a' }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Москва"}' } }],
        reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'b', signature: 'opaque' }] }, finish_reason: 'tool_calls' }] },
      { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.encrypted', index: 1, data: 'private' }] },
        finish_reason: 'tool_calls' }], usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 } },
    ];
    await writer.write(encoder.encode(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'));
    void writer.close().catch(() => undefined);
    const tail = await new Response(new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
    })).text();
    const events = tail.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    expect(events.slice(0, 2)).toEqual([{ type: 'reasoning_delta', text: 'a' }, { type: 'reasoning_delta', text: 'b' }]);
    expect(events.map(({ type }) => type)).toEqual(['reasoning_delta', 'reasoning_delta', 'tool_call', 'done']);
    expect(events[2]?.call).toEqual({ type: 'toolCall', id: 'call_1', name: 'weather', arguments: { city: 'Москва' } });
    const { completion } = events[3]!;
    expect(completion).toMatchObject({ reasoning: 'ab', finishReason: 'tool_calls', usage: { totalTokens: 12 } });

    const followUp = await request(generatePath, { method: 'POST', cookie, body: {
      messages: [...greeting, completion.message, { role: 'tool', callId: 'call_1', content: { temperature: 18 } }], tools,
    } });
    expect(followUp.status).toBe(200);
    expect(continuation).toEqual([
      ...greeting,
      { role: 'assistant', content: 'Привет', tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'weather', arguments: '{"city":"Москва"}' } },
      ], reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'ab', signature: 'opaque' },
        { type: 'reasoning.encrypted', index: 1, data: 'private' }] },
      { role: 'tool', tool_call_id: 'call_1', content: '{"temperature":18}' },
    ]);
  } finally {
    downstream.abort();
    void writer.abort().catch(() => undefined);
    mock.mockRestore();
  }
});

test('maps upstream HTTP and streaming failures without exposing provider payloads', async () => {
  const cookie = createTestSession('error-owner');
  const key = 'do-not-echo-this-key';
  await saveGenerationPreset(cookie, 'openai', key);
  const mock = mockGeneration((_url, init) => {
    const input = JSON.parse(String(init?.body));
    if (!input.stream) return Response.json({ error: { message: key } }, { status: 429 });
    const content = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n';
    const errorEvent = `event: error\ndata: ${JSON.stringify({ error: { message: key } })}\n\n`;
    return new Response(input.top_p ? content : content + errorEvent, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  try {
    const post = (extra: Partial<LlmRequest>) => request(generatePath, { method: 'POST', cookie, body: { messages: greeting, ...extra } });
    const beforeStream = await post({});
    expect(beforeStream.status).toBe(429);
    expect(await beforeStream.json()).toEqual({ code: 'provider_rate_limit' });
    const afterStart = await (await post({ stream: true })).text();
    expect(afterStart).toContain('event: text_delta');
    expect(afterStart).toContain('event: error');
    expect(afterStart).toContain('data: {"type":"error","code":"provider_unavailable"}');
    expect(afterStart).not.toContain(key);
    expect(afterStart).not.toContain('event: done');
    const truncated = await (await post({ stream: true, parameters: { topP: 0.5 } })).text();
    expect(truncated).toContain('"code":"provider_protocol"');
    expect(truncated).not.toContain('event: done');
  } finally {
    mock.mockRestore();
  }
});

test('cancels the upstream stream when the client disconnects', async () => {
  const cookie = createTestSession('cancel-owner');
  await saveGenerationPreset(cookie, 'openai', 'key-for-cancellation');
  const cancelled = Promise.withResolvers<void>();
  const release = new AbortController();
  let upstreamSignal: AbortSignal | null | undefined;
  const mock = mockGeneration((_url, init) => {
    upstreamSignal = init?.signal;
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n'));
        release.signal.addEventListener('abort', () => {
          if (!upstreamSignal?.aborted) controller.close();
        }, { once: true });
      },
      cancel() { cancelled.resolve(); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const client = new AbortController();
  try {
    const reply = await fetch(`${baseUrl}${generatePath}`, {
      method: 'POST', signal: client.signal,
      headers: { Cookie: cookie, 'X-Kuroko-Request': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: greeting, stream: true }),
    });
    const event = await reply.body!.getReader().read();
    expect(new TextDecoder().decode(event.value)).toContain('event: text_delta');
    client.abort();
    const timeout = AbortSignal.timeout(2000);
    await Promise.race([
      cancelled.promise,
      new Promise<never>((_, reject) => timeout.addEventListener('abort', () => reject(timeout.reason), { once: true })),
    ]);
    expect(upstreamSignal?.aborted).toBe(true);
  } finally {
    client.abort();
    release.abort();
    mock.mockRestore();
  }
});

test('deletes only the confirmed account and cascades to its sessions and secrets', async () => {
  const other = await register('other');
  const { id: otherId } = await other.json() as { id: number };
  expect((await register('owner')).status).toBe(201);
  const first = sessionCookie(await login('owner')).token;
  const second = sessionCookie(await login('owner', true)).token;
  const otherCookie = sessionCookie(await login('other')).token;
  const path = '/auth/account';
  const body = { username: 'owner', currentPassword: password };
  for (const [cookie, name] of [[first, 'Owner secret'], [otherCookie, 'Other secret']] as const) {
    const created = await addKey(cookie, 'openai', name, 'test-key-value');
    expect(created.status).toBe(201);
    const { id } = await created.json() as ProviderKey;
    expect((await request(`${connectionPath}/presets`, { method: 'POST', cookie, body: {
      name: 'Default preset', provider: 'openai', keyId: id, settings: { ...defaultConnectionSettings, model: 'test-model' },
    } })).status).toBe(201);
    expect((await request('/settings/chat', { method: 'PUT', cookie, body: defaultChatSettings })).status).toBe(200);
    expect((await request('/settings/instructions/presets', { method: 'POST', cookie, body: { name: 'Style', text: name } })).status).toBe(201);
  }

  expect((await request(path, { method: 'DELETE', cookie: first, body, withHeader: false })).status).toBe(403);
  expect((await request(path, { method: 'DELETE', cookie: first, account: otherId, body })).status).toBe(401);
  expect((await request(path, { method: 'DELETE', cookie: first, body: { ...body, username: 'other' } })).status).toBe(400);
  expect((await request(path, { method: 'DELETE', cookie: first, body: { ...body, currentPassword: 'wrong' } })).status).toBe(400);
  expect((await request('/auth/session', { cookie: first })).status).toBe(200);

  const deleted = await request(path, { method: 'DELETE', cookie: first, body });
  expect(deleted.status).toBe(204);
  expect(deleted.headers.get('set-cookie')).toContain('__Host-kuroko_session=;');
  expect((await request('/auth/session', { cookie: first })).status).toBe(401);
  expect((await request(connectionPath, { cookie: second })).status).toBe(401);
  expect((await login('owner')).status).toBe(401);
  expect(db.query('SELECT name FROM secrets').all()).toEqual([{ name: 'Other secret' }]);
  expect(db.query('SELECT user_id FROM connection_presets').all()).toEqual([{ user_id: otherId }]);
  expect(db.query('SELECT user_id FROM chat_settings').all()).toEqual([{ user_id: otherId }]);
  expect(db.query('SELECT user_id FROM instruction_presets').all()).toEqual([{ user_id: otherId }]);
  expect((await request('/auth/session', { cookie: otherCookie })).status).toBe(200);

  expect((await register('owner')).status).toBe(201);
  const fresh = sessionCookie(await login('owner')).token;
  expect(await (await request(connectionPath, { cookie: fresh })).json()).toEqual({ activePresetId: null, presets: [], keys: [] });
});
