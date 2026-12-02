import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../../apps/api/src/app';
import { openDatabase } from '../../apps/api/src/storage/database';
import { loadVaultKey } from '../../apps/api/src/storage/vaultKey';
import type { ChatMessage, ChatNavigationResult, SavedChat } from '../../packages/contracts/src/chat';
import type { ActiveChatInstruction } from '../../packages/contracts/src/instructions';
import type { SavedRealm } from '../../packages/contracts/src/realms';
import { campaignChatId, campaignTitle, loadCampaign, type Campaign } from './fixture';
import { reviewInput, scoreReview, verifyCanon, verifyReview } from './review';

const login = { username: 'memory-demo', password: 'upper-locks-local-demo' };
const chatPath = '/chats/' + campaignChatId;
type Call = <T>(path: string, method?: 'GET' | 'POST' | 'PUT', body?: object) => Promise<T>;

function makeClient(api: string) {
  let cookie: string | undefined;
  async function request(path: string, method = 'GET', body?: object) {
    const headers = new Headers({ 'X-Kuroko-Request': '1' });
    if (cookie) headers.set('Cookie', cookie);
    if (body) headers.set('Content-Type', 'application/json');
    return fetch(api + path, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  }
  async function call<T>(path: string, method?: 'GET' | 'POST' | 'PUT', body?: object) {
    const response = await request(path, method, body);
    if (!response.ok) throw new Error((method ?? 'GET') + ' ' + path + ' HTTP ' + response.status + ' ' + await response.text());
    return await response.json() as T;
  }
  return {
    async authenticate() {
      const session = await request('/auth/login', 'POST', login);
      if (session.status === 401) {
        await session.body?.cancel();
        await call('/auth/register', 'POST', login);
      }
      const response = session.ok ? session : await request('/auth/login', 'POST', login);
      assert(response.ok, 'Failed to sign in to the isolated fixture');
      cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
      assert(cookie, 'Missing session cookie');
      await response.body?.cancel();
    },
    async findChat() {
      const response = await request(chatPath);
      if (response.status === 404) { await response.body?.cancel(); return; }
      assert(response.ok, 'Failed to load fixture chat');
      return await response.json() as SavedChat;
    },
    call,
  };
}

function selectVariant(call: Call, chat: SavedChat, replyId: number, index: number) {
  return call<SavedChat>(chatPath + '/reply-variant', 'PUT', { revision: chat.revision, replyId, index });
}

async function installAlternate(call: Call, saved: SavedChat, alternate: ChatMessage) {
  const regenerated = await call<SavedChat>(chatPath, 'PUT', {
    revision: saved.revision, replaceId: alternate.id, messages: [...saved.messages.slice(0, -1), alternate],
  });
  assert.equal(regenerated.replyVariants?.[alternate.id]?.total, 2);
  return selectVariant(call, regenerated, alternate.id, 0);
}

async function seed(client: ReturnType<typeof makeClient>, campaign: Campaign) {
  const { persona, world, messages, alternate } = campaign;
  let chat = await client.findChat();
  if (chat && chat.messages.length > 1) {
    const matchesFixture = chat.messages.length === messages.length && chat.messages.every(({ id, role, text, time }, index) => {
      const expected = messages[index];
      return expected?.id === id && expected.role === role && expected.text === text && expected.time === time;
    });
    return matchesFixture && !chat.replyVariants?.[alternate.id] ? installAlternate(client.call, chat, alternate) : chat;
  }
  const realm = await client.call<SavedRealm>('/realms', 'POST', world);
  await client.call('/personas', 'POST', persona);
  await client.call('/personas/' + persona.id + '/bindings', 'PUT', { scope: 'world', pinned: true, targetId: realm.id });
  chat ??= await client.call<ChatNavigationResult>('/chats', 'POST', { realmId: realm.id, id: campaignChatId });
  assert.equal(chat.messages[0]?.text, messages[0]?.text);
  await client.call(chatPath + '/title', 'PUT', { title: campaignTitle });
  const current = await client.call<SavedChat>(chatPath);
  const saved = await client.call<SavedChat>(chatPath, 'PUT', { revision: current.revision, messages });
  assert.equal(saved.messages.length, messages.length);
  return installAlternate(client.call, saved, alternate);
}

async function verifyApi(call: Call, campaign: Campaign, canonical: SavedChat) {
  const opened = await call<ChatNavigationResult>(chatPath + '/open', 'POST');
  const expected = campaign.messages.map(({ id, role, text, time }) => ({ id, role, text, time }));
  assert.deepEqual(opened.messages.map(({ id, role, text, time }) => ({ id, role, text, time })), expected);
  assert(opened.realmId);
  const realm = await call<SavedRealm>('/realms/' + opened.realmId);
  assert.equal(realm.realm.id, campaign.world.id);
  assert.equal(opened.title, campaignTitle);
  assert.equal(opened.personaSelection.id, campaign.persona.id);
  assert(opened.messages.filter(({ role }) => role === 'user').every(({ author }) => author?.personaId === campaign.persona.id));

  const replyId = campaign.alternate.id;
  const alternate = await selectVariant(call, canonical, replyId, 1);
  assert.equal(alternate.messages.at(-1)?.text, campaign.alternate.text);
  const restored = await selectVariant(call, alternate, replyId, 0);
  assert.equal(restored.messages.at(-1)?.text, expected.at(-1)?.text);
  const question: ChatMessage = { id: replyId + 1, role: 'user', time: restored.messages.at(-1)!.time + 1000,
    text: 'У кого сейчас папка «Сухой берег»? Где лежит подлинник книги?' };
  const withQuestion = await call<SavedChat>(chatPath, 'PUT', { revision: restored.revision, messages: [...restored.messages, question] });
  const prompt = await call<ActiveChatInstruction>(chatPath + '/reply-prompt', 'POST', { revision: withQuestion.revision });
  assert(prompt.text?.includes(campaign.persona.name));
  assert.equal(prompt.messages?.length, campaign.messages.length + 1);
  assert.deepEqual(prompt.messages?.at(-1), { role: 'user', content: question.text });
  return prompt.messages!.length;
}

async function start(campaign: Campaign, persistent: boolean) {
  const webDir = fileURLToPath(new URL('../../dist/web/', import.meta.url));
  if (persistent) assert(await Bun.file(join(webDir, 'index.html')).exists(), 'Build the web app with bun run build');
  const port = persistent ? Number(process.env.KUROKO_CAMPAIGN_PORT ?? '3192') : 0;
  assert(Number.isInteger(port) && port >= 0 && port <= 65535, 'Invalid demo port');
  const dataDir = fileURLToPath(new URL('../../data/memory-campaign/', import.meta.url));
  const path = persistent ? join(dataDir, 'kuroko.sqlite') : ':memory:';
  if (persistent) mkdirSync(dataDir, { recursive: true });
  const key = persistent ? loadVaultKey(dataDir, path) : randomBytes(32);
  const db = openDatabase(path, key);
  const shutdown = new AbortController();
  const app = createApp({ db, vaultKey: key, secureCookie: false, webDir: persistent ? webDir : undefined,
    sceneWorkerSignal: persistent ? shutdown.signal : undefined });
  const server = app.listen(port, '127.0.0.1');
  let serving = false;
  try {
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = 'http://127.0.0.1:' + address.port;
    const client = makeClient(url + '/api');
    await client.authenticate();
    const chat = await seed(client, campaign);
    if (persistent) {
      serving = true;
      const stop = () => {
        shutdown.abort();
        server.close(() => db.close());
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      console.log(JSON.stringify({ url, chat: chat.title, chatId: chat.id, demoAccount: login }));
    } else {
      assert.equal((await seed(client, campaign)).revision, chat.revision, 'Reruns must preserve the saved chat');
      const preparedMessages = await verifyApi(client.call, campaign, chat);
      console.log(JSON.stringify({ api: 'ok', messages: campaign.messages.length, preparedMessages, variants: 2 }));
    }
  } finally {
    if (!serving) {
      shutdown.abort();
      server.closeAllConnections();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  }
}

const [command = 'check', arg, branch] = process.argv.slice(2);
const campaign = await loadCampaign();
verifyCanon(campaign);
switch (command) {
  case 'check': {
    console.log(JSON.stringify({ scenes: campaign.scenes.length, tokens: campaign.tokens, ...verifyReview(campaign) }));
    await start(campaign, false);
    break;
  }
  case 'demo': await start(campaign, true); break;
  case 'export': console.log(JSON.stringify({ persona: campaign.persona, world: campaign.world,
    chat: { id: campaignChatId, title: campaignTitle, messages: campaign.messages, alternate: campaign.alternate }, tokens: campaign.tokens }, null, 2)); break;
  case 'review-input': console.log(JSON.stringify(reviewInput(campaign, arg === 'alternate'), null, 2)); break;
  case 'score': {
    assert(arg, 'Provide the path to a JSON proposal file');
    const score = scoreReview(campaign, await Bun.file(arg).json(), branch === 'alternate');
    console.log(JSON.stringify(score, null, 2));
    if (score.passed !== score.total) process.exitCode = 1;
    break;
  }
  default: throw new Error('Expected check, demo, export, review-input, or score');
}
