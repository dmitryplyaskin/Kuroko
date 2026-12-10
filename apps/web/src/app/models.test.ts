import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allSettled, createWatch, fork, scopeBind } from 'effector';
import type { ChatCreateRequest, ChatMessage, ChatReplyVariantSelection, ChatSnapshot, SavedChat } from '@kuroko/contracts/chat';
import type { SavedAgent } from '@kuroko/contracts/agents';
import type { SavedRealm } from '@kuroko/contracts/realms';
import { defaultChatSettings } from '@kuroko/contracts/chatSettings';
import { defaultConnectionSettings, type ConnectionState } from '@kuroko/contracts/connectionSettings';
import { isToolId, type ToolId } from '@kuroko/contracts/tools';
import { defaultWorldSearchSettings, type WorldSearchSettingsState } from '@kuroko/contracts/worldSearchSettings';
import { appStarted } from '../platform/lifecycle';
import { ApiError } from '../shared/http/api';
import {
  $activeSession, $session, checkSessionFx, protectedRequestFailed, sessionEndRequested, sessionRetryRequested, sessionUserReceived,
} from '../platform/session/model';
import {
  $appliedChatSettings, $chatSettingsDirty, $chatSettingsDraft, $chatSettingsSubmission, chatSettingsChanged,
  chatSettingsInitialized, chatSettingsSaveRequested, loadChatSettingsFx, saveChatSettingsFx,
} from '../features/chat/settings/model';
import {
  $connectionDirty, $connectionLoad, $connectionSelection, $presetPending, connectionActionRequested, connectionClosed, connectionDraftChanged,
  connectionModelsRequested, connectionOpened, connectionPresetChangeFx, connectionProviderChanged, connectionTabClosed,
  $connectionValidation, connectionValidationRequested, loadConnectionFx, mutateConnectionFx,
} from '../features/connection/model';
import { $modelCatalog, loadModelCatalogFx } from '../features/connection/modelCatalog';
import { $embeddingDirty, $embeddingDraft, embeddingPresetControls, embeddingsChanged, embeddingsClosed, embeddingsOpened } from '../features/embeddings/model';
import { $agentEditor, $agentLibrary, agentDraftChanged, agentEditorOpened, agentSaveRequested, agentsOpened } from '../features/agents/model';
import { $instructionDirty, $instructions, changeInstructionFx, instructionSectionEdited, instructionsOpened } from '../features/instructions/model';
import { templatePreview } from '../shared/prompt-templates/templateQueries';
import {
  $realmAvatarOperation, $realmEditor, processRealmAvatarFx, realmAvatarSelected,
  realmEditorActionRequested, realmEditorCreated, realmEditorDraftChanged, realmEditorOpened,
} from '../features/realms/model';
import {
  $enabledTools, $temporaryAgentToolsSelection, loadToolSettingsFx, temporaryAgentToolsChanged,
  temporaryAgentToolsResetRequested, toolManagerOpened, toolsInitialized, toolSettingChanged, toolSettingsRetried,
} from '../features/tools/model';
import {
  $activeSubagents, $chatActivity, $chatAnnouncement, $chatDraft, $chatDraftsDirty, $chatError, $chatGmMode, $chatId, $chatRegenerateId, $chatReplyVariants,
  $chatCanAppendToDraft, $chatCanSend, $chatLocked, $chatMissing, $chatPreparingInput, $chatRows, $chats, $replyId, $replyPhase, $savedChatList, $unlinkedChat,
  chatCreateRequested, chatDraftAppendRequested, chatDraftChanged, chatDraftRestored, chatDraftTranslationRequested, chatGmModeChanged, chatHidden,
  chatOpenRequested, chatPreparedSendRequested, chatSendRequested, chatShown, chatStopRequested, chatTokenViewChanged,
  messageDeleteRequested, messageEditChanged, messageEditRequested, messageEditSubmitted, messageRegenerateRequested, realmChatCreateRequested, replyVariantRequested,
} from '../features/chat/model';
import { translationInputTransform } from '@kuroko/contracts/translation';

const user = { id: 1, username: 'Лина' };
const noChatSettings = () => ({ settings: null, legacy: undefined });

const connection: ConnectionState = {
  activePresetId: 'one',
  presets: [{
    ...defaultConnectionSettings, id: 'one', name: 'Первый пресет', model: 'demo-model', provider: 'openai', keyId: 'key', revision: 0,
  }],
  keys: [
    { id: 'key', name: 'Первый ключ', provider: 'openai' },
    { id: 'other-key', name: 'Второй ключ', provider: 'anthropic' },
  ],
};

test('startup can retry after a network error and enters the workspace after restoring a session', async () => {
  let attempts = 0;
  const scope = fork({
    handlers: [
      [checkSessionFx, () => {
        if (++attempts === 1) throw new Error('Unavailable');
        return user;
      }],
    ],
  });

  await allSettled(appStarted, { scope });
  assert.equal(scope.getState($session).status, 'unavailable');
  await allSettled(sessionRetryRequested, { scope });
  assert.deepEqual(scope.getState($activeSession)?.user, user);
  await allSettled(sessionRetryRequested, { scope });
  assert.equal(attempts, 2);
});

test('a late 401 after signing in again as the same user leaves the new session intact', async () => {
  const oldSave = Promise.withResolvers<typeof defaultChatSettings>();
  const scope = fork({
    handlers: [[loadChatSettingsFx, noChatSettings], [saveChatSettingsFx, () => oldSave.promise]],
  });

  await allSettled(chatSettingsInitialized, { scope });
  await allSettled(sessionUserReceived, { scope, params: user });
  const oldSession = scope.getState($activeSession)!;
  await allSettled(chatSettingsChanged, { scope, params: { fontSize: 20 } });
  scopeBind(chatSettingsSaveRequested, { scope })();
  assert.equal(scope.getState($chatSettingsSubmission).status, 'saving');
  scopeBind(sessionEndRequested, { scope })({ session: oldSession });
  assert.equal(oldSession.signal.aborted, true);
  assert.deepEqual(scope.getState($chatSettingsDraft), defaultChatSettings);
  scopeBind(sessionUserReceived, { scope })(user);

  oldSave.reject(new ApiError(401, 'auth_required'));
  await allSettled(scope);

  assert.equal(scope.getState($session).status, 'authenticated');
  assert.notEqual(scope.getState($activeSession), oldSession);
  assert.equal(scope.getState($chatSettingsSubmission).status, 'idle');
  assert.deepEqual(scope.getState($appliedChatSettings), defaultChatSettings);

  await allSettled(protectedRequestFailed, {
    scope, params: { session: scope.getState($activeSession)!, error: new ApiError(401, 'auth_required') },
  });
  assert.equal(scope.getState($session).status, 'guest');
});

test('a late successful load leaves the chat settings of a new session for the same user intact', async () => {
  const freshSettings = { ...defaultChatSettings, fontSize: 20 };
  const oldLoad = Promise.withResolvers<Awaited<ReturnType<typeof loadChatSettingsFx>>>();
  let requests = 0;
  const scope = fork({
    handlers: [[loadChatSettingsFx, () => ++requests === 1 ? oldLoad.promise : { settings: freshSettings, legacy: undefined }]],
  });

  await allSettled(chatSettingsInitialized, { scope });
  const signIn = scopeBind(sessionUserReceived, { scope });
  signIn(user);
  const oldSession = scope.getState($activeSession)!;
  scopeBind(sessionEndRequested, { scope })({ session: oldSession });
  signIn(user);
  await Promise.resolve();

  assert.equal(requests, 2);
  assert.equal(oldSession.signal.aborted, true);
  assert.deepEqual(scope.getState($appliedChatSettings), freshSettings);
  oldLoad.resolve({ settings: { ...defaultChatSettings, fontSize: 24 }, legacy: undefined });
  await allSettled(scope);

  assert.deepEqual(scope.getState($appliedChatSettings), freshSettings);
  assert.deepEqual(scope.getState($chatSettingsDraft), freshSettings);
});

test('legacy chat preferences are a draft and are applied only after a successful save', async () => {
  const legacy = { ...defaultChatSettings, fontSize: 22 };
  const saving = Promise.withResolvers<typeof defaultChatSettings>();
  const scope = fork({
    handlers: [
      [loadChatSettingsFx, () => ({ settings: null, legacy })],
      [saveChatSettingsFx, ({ draft }: Parameters<typeof saveChatSettingsFx>[0]) => {
        assert.deepEqual(draft, legacy);
        return saving.promise;
      }],
    ],
  });

  await allSettled(chatSettingsInitialized, { scope });
  await allSettled(sessionUserReceived, { scope, params: user });
  assert.deepEqual(scope.getState($chatSettingsDraft), legacy);
  assert.equal(scope.getState($chatSettingsDirty), true);
  assert.deepEqual(scope.getState($appliedChatSettings), defaultChatSettings);

  scopeBind(chatSettingsSaveRequested, { scope })();
  scopeBind(chatSettingsChanged, { scope })({ fontSize: 25 });
  assert.deepEqual(scope.getState($chatSettingsDraft), legacy);
  saving.resolve(legacy);
  await allSettled(scope);

  assert.equal(scope.getState($chatSettingsDirty), false);
  assert.deepEqual(scope.getState($appliedChatSettings), legacy);
});

test('copying a saved connection keeps the current draft and applying it loads its saved settings', async () => {
  const copy = { ...connection.presets[0]!, id: 'copy', name: 'Копия' };
  const fresh = { ...connection.presets[0]!, model: 'changed-remotely', revision: 1 };
  const copied = { ...connection, presets: [fresh, copy] };
  const scope = fork({
    handlers: [
      [loadConnectionFx, () => connection],
      [mutateConnectionFx, ({ mutation }: Parameters<typeof mutateConnectionFx>[0]) => {
        if (mutation.kind === 'savePreset') {
          assert.equal(mutation.id, 'one');
          assert.equal(mutation.preset.revision, 0);
          assert.equal(mutation.preset.settings.model, 'custom-model');
          throw new ApiError(409, 'preset_conflict');
        }
        assert.equal(mutation.kind, 'managePreset');
        const { action } = mutation;
        if (action.kind === 'apply' && action.id === 'missing') throw new ApiError(404, 'preset_not_found');
        return { kind: 'managePreset', action, state: action.kind === 'copy' ? copied : { ...copied, activePresetId: copy.id } };
      }],
    ],
  });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  await allSettled(connectionDraftChanged, { scope, params: { model: 'custom-model' } });
  await allSettled(connectionPresetChangeFx, { scope, params: { kind: 'copy', id: 'one', name: 'Копия' } });
  assert.equal(scope.getState($connectionSelection).presetId, 'one');
  assert.equal(scope.getState($connectionSelection).draft.model, 'custom-model');
  const stale = await allSettled(connectionPresetChangeFx, { scope, params: { kind: 'update', id: 'one' } });
  assert.equal(stale.status, 'fail');
  assert.equal(scope.getState($connectionSelection).draft.model, 'custom-model');

  const failed = await allSettled(connectionPresetChangeFx, { scope, params: { kind: 'apply', id: 'missing' } });
  assert.equal(failed.status, 'fail');
  assert.equal(scope.getState($connectionSelection).draft.model, 'custom-model');
  await allSettled(connectionPresetChangeFx, { scope, params: { kind: 'apply', id: copy.id } });
  assert.equal(scope.getState($connectionSelection).presetId, copy.id);
  assert.equal(scope.getState($connectionSelection).draft.model, 'demo-model');
});

test('connection validation tracks individual fields before saving a first preset', async () => {
  const scope = fork({ handlers: [[loadConnectionFx, () => ({ ...connection, presets: [], activePresetId: null })]] });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  const validation = () => scope.getState($connectionValidation);
  assert.equal(validation().attempted, false);
  await allSettled(connectionValidationRequested, { scope });
  assert.equal(validation().attempted, true);
  assert.equal(validation().issues.get('model'), 'model_id_invalid');
  await allSettled(connectionDraftChanged, { scope, params: { model: 'demo-model', temperature: 99 } });
  assert.deepEqual([...validation().issues.keys()], ['temperature']);
  await allSettled(connectionDraftChanged, { scope, params: { temperature: 1 } });
  assert.equal(validation().issues.size, 0);
  await allSettled(connectionProviderChanged, { scope, params: 'custom' });
  assert.equal(validation().attempted, false);
  assert.equal(validation().issues.get('baseUrl'), 'custom_api_url_invalid');
});

test('connection draft survives leaving settings and is cleared on logout', async () => {
  const scope = fork({ handlers: [[loadConnectionFx, () => connection]] });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  await allSettled(connectionDraftChanged, { scope, params: { model: 'changed' } });
  assert.equal(scope.getState($connectionDirty), true);
  await allSettled(connectionDraftChanged, { scope, params: { model: 'demo-model' } });
  assert.equal(scope.getState($connectionDirty), false);
  await allSettled(connectionDraftChanged, { scope, params: { model: 'changed' } });
  await allSettled(connectionClosed, { scope });
  assert.equal(scope.getState($connectionDirty), true);
  await allSettled(connectionOpened, { scope });
  assert.equal(scope.getState($connectionSelection).draft.model, 'changed');
  await allSettled(sessionEndRequested, { scope, params: { session: scope.getState($activeSession)! } });
  assert.equal(scope.getState($connectionDirty), false);
});

test('correcting a Custom API address clears the error and re-enables loading models and saving', async () => {
  const baseUrl = 'https://models.example.com/v1/';
  const correctedUrl = 'https://models.example.com/v2/';
  const preset = { ...connection.presets[0]!, provider: 'custom' as const, baseUrl };
  const state: ConnectionState = { ...connection, presets: [preset], keys: [
    { id: 'key', name: 'Custom API', provider: 'custom', origin: new URL(baseUrl).origin },
  ] };
  const catalogUrls: (string | undefined)[] = [];
  const savedUrls: (string | undefined)[] = [];
  const scope = fork({ handlers: [
    [loadConnectionFx, () => state],
    [loadModelCatalogFx, ({ baseUrl }: Parameters<typeof loadModelCatalogFx>[0]) => {
      catalogUrls.push(baseUrl);
      return { models: [{ id: preset.model }] };
    }],
    [mutateConnectionFx, ({ mutation }: Parameters<typeof mutateConnectionFx>[0]) => {
      if (mutation.kind !== 'savePreset') throw new Error('Expected a preset save');
      savedUrls.push(mutation.preset.settings.baseUrl);
      return { kind: 'savePreset', state: { ...state, presets: [{ ...preset, baseUrl: mutation.preset.settings.baseUrl, revision: 1 }] } };
    }],
  ] });
  const wrongUrl = 'https://other.example.com/v1';
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  await allSettled(connectionDraftChanged, { scope, params: { baseUrl: wrongUrl } });
  assert.equal(scope.getState($connectionSelection).keyOriginIssue, 'custom_api_key_origin_mismatch');
  await allSettled(connectionModelsRequested, { scope });
  assert.deepEqual(catalogUrls, []);
  assert.equal((await allSettled(connectionPresetChangeFx, { scope, params: { kind: 'update', id: preset.id } })).status, 'fail');
  assert.deepEqual(savedUrls, []);

  await allSettled(connectionDraftChanged, { scope, params: { baseUrl: correctedUrl } });
  assert.equal(scope.getState($connectionSelection).keyOriginIssue, null);
  await allSettled(connectionModelsRequested, { scope });
  assert.deepEqual(catalogUrls, [correctedUrl]);
  assert.equal((await allSettled(connectionPresetChangeFx, { scope, params: { kind: 'update', id: preset.id } })).status, 'done');
  assert.deepEqual(savedUrls, [correctedUrl]);

  await allSettled(connectionDraftChanged, { scope, params: { baseUrl: wrongUrl } });
  await allSettled(sessionEndRequested, { scope, params: { session: scope.getState($activeSession)! } });
  assert.equal(scope.getState($connectionSelection).keyOriginIssue, null);
});

test('a connection save finishing after leaving clears the saved draft', async () => {
  const pending = Promise.withResolvers<ConnectionState>();
  const saved = { ...connection, presets: connection.presets.map((preset) => ({ ...preset, model: 'changed' })) };
  let reads = 0;
  const scope = fork({ handlers: [
    [loadConnectionFx, () => ++reads === 1 ? connection : saved],
    [mutateConnectionFx, async () => ({ kind: 'savePreset', state: await pending.promise })],
  ] });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  scopeBind(connectionDraftChanged, { scope })({ model: 'changed' });
  void scopeBind(connectionPresetChangeFx, { scope })({ kind: 'update', id: 'one' });
  scopeBind(connectionClosed, { scope })();
  pending.resolve(saved);
  await allSettled(scope);
  assert.equal(scope.getState($connectionDirty), false);
  await allSettled(connectionOpened, { scope });
  assert.equal(scope.getState($connectionSelection).draft.model, 'changed');
});

test('changing provider cancels the old catalog and ignores its late result', async () => {
  const first = Promise.withResolvers<{ models: { id: string }[] }>();
  let firstController: AbortController | undefined;
  const scope = fork({
    handlers: [
      [loadConnectionFx, () => connection],
      [loadModelCatalogFx, ({ provider, controller }: Parameters<typeof loadModelCatalogFx>[0]) => {
        if (provider === 'anthropic') return { models: [{ id: 'current-model' }] };
        firstController = controller;
        return first.promise;
      }],
    ],
  });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  scopeBind(connectionModelsRequested, { scope })();
  assert.equal(scope.getState($modelCatalog).status, 'loading');

  scopeBind(connectionProviderChanged, { scope })('anthropic');
  assert.equal(firstController?.signal.aborted, true);
  assert.equal(scope.getState($modelCatalog).status, 'idle');
  scopeBind(connectionDraftChanged, { scope })({ keyId: 'other-key' });
  scopeBind(connectionModelsRequested, { scope })();

  first.resolve({ models: [{ id: 'stale-model' }] });
  await allSettled(scope);
  assert.deepEqual(scope.getState($modelCatalog), { status: 'ready', models: [{ id: 'current-model' }] });
});

test('re-entering settings waits for a connection write before loading its new snapshot', async () => {
  const saved = { ...connection, presets: connection.presets.map((preset) => ({ ...preset, model: 'saved-model' })) };
  const pending = Promise.withResolvers<ConnectionState>();
  let reads = 0;
  let writes = 0;
  const scope = fork({
    handlers: [
      [loadConnectionFx, () => ++reads === 1 ? connection : saved],
      [mutateConnectionFx, async () => {
        writes++;
        return { kind: 'savePreset', id: 'one', state: await pending.promise };
      }],
    ],
  });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  void scopeBind(connectionPresetChangeFx, { scope })({ kind: 'update', id: 'one' });
  scopeBind(connectionActionRequested, { scope })({ kind: 'deleteKey', id: 'key' });
  scopeBind(connectionClosed, { scope })();
  scopeBind(connectionOpened, { scope })();

  assert.equal(reads, 1);
  assert.equal(writes, 1);
  assert.equal(scope.getState($connectionLoad).status, 'loading');
  pending.resolve(saved);
  await allSettled(scope);

  assert.equal(reads, 2);
  assert.deepEqual(scope.getState($connectionLoad), { status: 'ready', data: saved });
  assert.equal(scope.getState($connectionSelection).draft.model, 'saved-model');
});

test('switching settings tabs keeps a connection draft until the pending write completes', async () => {
  const saved = { ...connection, presets: connection.presets.map((preset) => ({ ...preset, model: 'saved-model' })) };
  const pending = Promise.withResolvers<ConnectionState>();
  const scope = fork({
    handlers: [
      [loadConnectionFx, () => connection],
      [mutateConnectionFx, async () => ({ kind: 'savePreset', id: 'one', state: await pending.promise })],
    ],
  });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(connectionOpened, { scope });
  scopeBind(connectionDraftChanged, { scope })({ model: 'draft-model' });
  void scopeBind(connectionPresetChangeFx, { scope })({ kind: 'update', id: 'one' });
  scopeBind(connectionTabClosed, { scope })();
  assert.equal(scope.getState($connectionSelection).draft.model, 'draft-model');

  pending.resolve(saved);
  await allSettled(scope);
  assert.equal(scope.getState($connectionSelection).draft.model, 'saved-model');
  assert.equal(scope.getState($presetPending), false);
});

const sseHeaders = { 'Content-Type': 'text/event-stream' };
const encode = (text: string) => new TextEncoder().encode(text);
const sse = (value: object) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const completed = (text: string, reasoning?: string) => sse({
  type: 'done', completion: { message: { role: 'assistant', parts: [{ type: 'text', text }] }, finishReason: 'stop', reasoning },
});

async function openChat() {
  const scope = fork();
  await allSettled(toolsInitialized, { scope });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(chatShown, { scope });
  return scope;
}

test('composer extensions only append to the draft for the visible chat in the active session', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withSavedChats(async () => assert.fail('Appending a draft must not send a request'));
  try {
    const scope = await openChat();
    const session = scope.getState($activeSession)!;
    const chatId = scope.getState($chatId);
    assert.ok(chatId);
    await allSettled(chatTokenViewChanged, { scope, params: 'chat' });
    await allSettled(chatDraftChanged, { scope, params: 'My draft' });
    assert.equal(scope.getState($chatCanAppendToDraft), true);
    await allSettled(chatDraftAppendRequested, { scope, params: { session, chatId, text: 'Additional line' } });
    assert.equal(scope.getState($chatDraft), 'My draft\nAdditional line');

    await allSettled(chatDraftAppendRequested, { scope, params: { session, chatId: 'another-chat', text: 'Wrong chat' } });
    await allSettled(chatTokenViewChanged, { scope, params: 'log' });
    await allSettled(chatDraftAppendRequested, { scope, params: { session, chatId, text: 'Hidden composer' } });
    assert.equal(scope.getState($chatCanAppendToDraft), false);
    assert.equal(scope.getState($chatDraft), 'My draft\nAdditional line');

    await allSettled(sessionEndRequested, { scope, params: { session } });
    await allSettled(sessionUserReceived, { scope, params: user });
    await allSettled(chatShown, { scope });
    await allSettled(chatTokenViewChanged, { scope, params: 'chat' });
    assert.equal(scope.getState($chatId), chatId);
    assert.equal(scope.getState($chatCanAppendToDraft), true);
    await allSettled(chatDraftAppendRequested, { scope, params: { session, chatId, text: 'Earlier session' } });
    assert.equal(scope.getState($chatDraft), '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function withSavedChats(
  generate: typeof fetch, publishScene?: (chat: SavedChat) => Promise<string>, activeInstruction: () => string | null = () => null,
): typeof fetch {
  const chats: SavedChat[] = [];
  const enabled = new Set<ToolId>();
  const replyVersions = new Map<string, ChatMessage[]>();
  function keepVariant(chat: SavedChat, saved: SavedChat, replaceId?: number) {
    if (replaceId === undefined) return saved;
    const key = `${chat.id}/${replaceId}`;
    const versions = replyVersions.get(key) ?? [chat.messages.at(-1)!];
    versions.push(saved.messages.at(-1)!);
    replyVersions.set(key, versions);
    return { ...saved, replyVariants: { ...chat.replyVariants, [replaceId]: { index: versions.length - 1, total: versions.length } } };
  }
  return async (input, init) => {
    if (typeof input === 'string' && input.startsWith('/api/settings/instructions/active?')) {
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).get('X-Kuroko-Account'), String(user.id));
      const chatId = new URL(input, 'http://localhost').searchParams.get('chat');
      assert.ok(chats.some(({ id }) => chatId === id));
      return Response.json({ text: activeInstruction() });
    }
    if (input === '/api/settings/tools') return Response.json({ enabled: [...enabled] });
    if (typeof input === 'string' && input.startsWith('/api/settings/tools/')) {
      const id = input.split('/').at(-1);
      assert.ok(isToolId(id));
      assert.equal(init?.method, 'PUT');
      if (JSON.parse(String(init.body)).enabled) enabled.add(id);
      else enabled.delete(id);
      return Response.json({ enabled: [...enabled] });
    }
    if (input === '/api/chats') {
      if (init?.method === 'GET') return Response.json(chats.map(({ id, title, createdAt, updatedAt, realmId }) => ({ id, title, createdAt, updatedAt, realmId })));
      assert.equal(init?.method, 'POST');
      const body = init.body ? JSON.parse(String(init.body)) as ChatCreateRequest : undefined;
      const createdAt = Date.now();
      const chat: SavedChat = { id: body?.id ?? String(chats.length + 1), title: '', createdAt, updatedAt: createdAt, revision: 0,
        messages: [], gmMode: false, ...(body && { realmId: body.realmId }) };
      chats.unshift(chat);
      return Response.json(chat, { status: 201 });
    }
    if (typeof input === 'string' && input.startsWith('/api/chats/')) {
      const gmReply = input.endsWith('/gm-reply');
      const replyPrompt = input.endsWith('/reply-prompt');
      const selectVariant = input.endsWith('/reply-variant');
      const enter = input.endsWith('/open');
      const path = gmReply || replyPrompt || selectVariant || enter ? input.slice(0, input.lastIndexOf('/')) : input;
      const index = chats.findIndex((chat) => `/api/chats/${chat.id}` === path);
      assert.ok(index >= 0);
      const chat = chats[index]!;
      if (replyPrompt) {
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('X-Kuroko-Account'), String(user.id));
        const { revision, replaceId } = JSON.parse(String(init?.body));
        assert.equal(revision, chat.revision);
        if (replaceId !== undefined) assert.equal(replaceId, chat.messages.at(-1)?.id);
        return Response.json({ text: activeInstruction() });
      }
      if (enter) {
        assert.equal(init?.method, 'POST');
        return Response.json({ ...chat, personaSelection: { id: null } });
      }
      if (gmReply) {
        assert.ok(chat.gmMode && publishScene);
        assert.equal(init?.method, 'POST');
        const { revision, replaceId } = JSON.parse(String(init.body));
        assert.equal(revision, chat.revision);
        if (replaceId !== undefined) assert.equal(replaceId, chat.messages.at(-1)?.id);
        const messages = replaceId === undefined ? chat.messages : chat.messages.slice(0, -1);
        const text = await publishScene({ ...chat, messages });
        const message = { id: messages.at(-1)!.id + 1, role: 'assistant' as const, text, time: Date.now() };
        const saved = keepVariant(chat, { ...chat, revision: chat.revision + 1, messages: [...messages, message] }, replaceId);
        chats[index] = saved;
        return Response.json(saved);
      }
      if (selectVariant) {
        assert.equal(init?.method, 'PUT');
        const { revision, replyId, index: selected } = JSON.parse(String(init.body)) as ChatReplyVariantSelection & { revision: number };
        const versions = replyVersions.get(`${chat.id}/${replyId}`);
        assert.equal(revision, chat.revision);
        assert.ok(versions?.[selected]);
        const messages = chat.messages.map((message) => message.id === replyId ? versions[selected]! : message);
        const replyVariants = { ...chat.replyVariants, [replyId]: { index: selected, total: versions.length } };
        const saved = { ...chat, revision: revision + 1, messages, replyVariants };
        chats[index] = saved;
        return Response.json(saved);
      }
      if (init?.method === 'GET') return Response.json(chat);
      assert.equal(init?.method, 'PUT');
      const { revision, messages, gmMode, replaceId } = JSON.parse(String(init.body)) as ChatSnapshot;
      assert.equal(revision, chat.revision);
      const preserved = messages.map((message) => {
        const previous = chat.messages.find(({ id, text }) => id === message.id && text === message.text);
        return previous?.modelText === undefined ? message : { ...message, modelText: previous.modelText };
      });
      const saved = keepVariant(chat, { ...chat, revision: revision + 1, messages: preserved, gmMode: gmMode ?? chat.gmMode }, replaceId);
      chats[index] = saved;
      return Response.json(saved);
    }
    return generate(input, init);
  };
}

test('GM chat uses the server publication and restores its mode without re-saving the response', async () => {
  const originalFetch = globalThis.fetch;
  const waiting = Promise.withResolvers<void>();
  const scene = Promise.withResolvers<string>();
  const revisions: number[] = [];
  globalThis.fetch = withSavedChats(async () => {
    assert.fail('GM chat must not call the browser generation endpoint');
  }, async (chat) => {
    revisions.push(chat.revision);
    waiting.resolve();
    if (revisions.length === 2) {
      assert.deepEqual(chat.messages.map(({ text }) => text), ['Осматриваю ворота']);
      return 'Ворота заперты.';
    }
    return scene.promise;
  });
  const scope = await openChat();
  try {
    assert.equal(scope.getState($chatGmMode), false);
    await allSettled(toolSettingChanged, { scope, params: { id: 'test_echo', enabled: true } });
    await allSettled(chatGmModeChanged, { scope, params: true });
    assert.equal(scope.getState($chatGmMode), true);

    await allSettled(chatDraftChanged, { scope, params: 'Осматриваю ворота' });
    scopeBind(chatSendRequested, { scope })();
    await waiting.promise;
    assert.notEqual(scope.getState($replyId), null);
    assert.deepEqual(scope.getState($chatRows).map(({ text, toolCalls }) => [text, toolCalls]), [
      ['Осматриваю ворота', undefined], ['', undefined],
    ]);
    scene.resolve('Ворота приоткрыты.');
    await allSettled(scope);
    assert.equal(scope.getState($chatError), null);
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), ['Осматриваю ворота', 'Ворота приоткрыты.']);
    await allSettled(messageRegenerateRequested, { scope, params: 2 });
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), ['Осматриваю ворота', 'Ворота заперты.']);
    assert.deepEqual(scope.getState($chatReplyVariants), { 2: { index: 1, total: 2 } });

    const id = scope.getState($chatId);
    await allSettled(chatCreateRequested, { scope });
    assert.equal(scope.getState($chatGmMode), false);
    await allSettled(chatOpenRequested, { scope, params: id });
    assert.equal(scope.getState($chatGmMode), true);
    assert.equal(scope.getState($chatRows).at(-1)?.text, 'Ворота заперты.');
    await allSettled(chatDraftChanged, { scope, params: 'Заглядываю внутрь' });
    await allSettled(chatSendRequested, { scope });
    assert.deepEqual(revisions, [2, 3, 5]);
  } finally {
    scene.resolve('');
    globalThis.fetch = originalFetch;
  }
});

test('prepared input waits for a saved translation and cancellation never starts generation', async () => {
  const originalFetch = globalThis.fetch;
  const saves: AbortSignal[] = [];
  const pending = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const received = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let generations = 0;
  const fetchChat = withSavedChats(async (_input, init) => {
    generations++;
    const { messages } = JSON.parse(String(init?.body));
    assert.deepEqual(messages, [{ role: 'user', content: 'Open the gate' }]);
    return new Response(completed('The guard nods'), { headers: sseHeaders });
  });
  globalThis.fetch = async (input, init) => {
    const body = init?.body && JSON.parse(String(init.body)) as ChatSnapshot;
    if (body && body.inputTransform) {
      const index = saves.length;
      saves.push(init!.signal!);
      received[index]!.resolve();
      await pending[index]!.promise;
      init!.signal!.throwIfAborted();
      const messages = body.messages.map((message) => ({ ...message, modelText: 'Open the gate' }));
      return fetchChat(input, { ...init, body: JSON.stringify({ ...body, messages }) });
    }
    return fetchChat(input, init);
  };
  try {
    const scope = await openChat();
    await allSettled(chatDraftChanged, { scope, params: 'Открываю ворота' });
    const send = scopeBind(chatPreparedSendRequested, { scope });
    send(translationInputTransform);
    await received[0]!.promise;
    assert.equal(scope.getState($chatPreparingInput), true);
    assert.equal(scope.getState($replyId), null);
    assert.equal(scope.getState($chatDraft), 'Открываю ворота');
    assert.equal(generations, 0);
    scopeBind(chatStopRequested, { scope })();
    assert.equal(saves[0]?.aborted, true);
    pending[0]!.resolve();
    await allSettled(scope);
    assert.equal(scope.getState($chatDraft), 'Открываю ворота');
    assert.equal(generations, 0);

    send(translationInputTransform);
    await received[1]!.promise;
    assert.equal(generations, 0);
    pending[1]!.resolve();
    await allSettled(scope);
    assert.equal(generations, 1);
    assert.equal(scope.getState($chatDraft), '');
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), ['Открываю ворота', 'The guard nods']);
  } finally {
    for (const deferred of pending) deferred.resolve();
    globalThis.fetch = originalFetch;
  }
});

test('a manually translated draft survives changing chats and sends the reviewed text once', async () => {
  const originalFetch = globalThis.fetch;
  const original = 'Открываю ворота';
  const translated = 'I open the gate';
  const reviewed = 'I open the iron gate';
  let previews = 0;
  let saves = 0;
  let generations = 0;
  const fetchChat = withSavedChats(async (input, init) => {
    assert.equal(input, '/api/llm/generate');
    generations++;
    assert.deepEqual(JSON.parse(String(init?.body)).messages, [{ role: 'user', content: reviewed }]);
    return new Response(completed('The guard nods'), { headers: sseHeaders });
  });
  globalThis.fetch = async (input, init) => {
    if (input === '/api/chats/1/prepare-input') {
      previews++;
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), { id: translationInputTransform, revision: 0, text: original });
      return Response.json({ text: translated });
    }
    if (input === '/api/chats/1' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body)) as ChatSnapshot;
      if (body.inputTransform) {
        saves++;
        const message = body.messages.at(-1)!;
        assert.equal(message.text, original);
        assert.deepEqual(body.inputTransform, { id: translationInputTransform, messageId: message.id, preparedText: reviewed });
        message.modelText = body.inputTransform.preparedText;
        return fetchChat(input, { ...init, body: JSON.stringify(body) });
      }
    }
    return fetchChat(input, init);
  };
  try {
    const scope = await openChat();
    const prepare = () => allSettled(chatDraftTranslationRequested, { scope, params: translationInputTransform });
    await allSettled(chatDraftChanged, { scope, params: original });
    await prepare();
    assert.equal(scope.getState($chatDraft), translated);
    assert.deepEqual(scope.getState($chatRows), []);
    const first = scope.getState($chatId);
    await allSettled(chatCreateRequested, { scope });
    const second = scope.getState($chatId);
    assert.notEqual(second, first);
    assert.equal(scope.getState($chatDraft), '');
    assert.equal(scope.getState($chatDraftsDirty), true);
    await allSettled(chatOpenRequested, { scope, params: first });
    assert.equal(scope.getState($chatDraft), translated);
    await allSettled(chatDraftRestored, { scope });
    assert.equal(scope.getState($chatDraft), original);
    await prepare();
    await allSettled(chatDraftChanged, { scope, params: reviewed });
    assert.equal(saves, 0);
    assert.equal(generations, 0);
    await allSettled(chatSendRequested, { scope });
    assert.equal(previews, 2);
    assert.equal(saves, 1);
    assert.equal(generations, 1);
    assert.equal(scope.getState($chatDraft), '');
    assert.equal(scope.getState($chatDraftsDirty), false);
    assert.equal(scope.getState($chatRows)[0]?.modelText, reviewed);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an embeddings draft keeps its revision across reloads and survives a failed preset switch', async () => {
  const originalFetch = globalThis.fetch;
  let settings: WorldSearchSettingsState = {
    activePresetId: 'one',
    presets: [
      { ...defaultWorldSearchSettings, id: 'one', name: 'One', revision: 1, dimensions: null },
      { ...defaultWorldSearchSettings, id: 'two', name: 'Two', model: 'two-model', revision: 1, dimensions: null },
    ],
    keys: [], index: { ready: 0, total: 0 },
  };
  let canApply = false;
  let submittedRevision: number | undefined;
  globalThis.fetch = async (input, init) => {
    if (input === '/api/settings/embeddings') return Response.json(settings);
    if (input === '/api/settings/embeddings/presets/one') {
      submittedRevision = JSON.parse(String(init?.body)).revision;
      return Response.json({ code: 'preset_conflict' }, { status: 409 });
    }
    if (input === '/api/settings/embeddings/presets/two/apply') {
      return canApply ? Response.json({ ...settings, activePresetId: 'two' }) : Response.json({ code: 'server_error' }, { status: 503 });
    }
    return originalFetch(input);
  };
  try {
    const scope = fork();
    await allSettled(sessionUserReceived, { scope, params: user });
    await allSettled(embeddingsOpened, { scope });
    await allSettled(embeddingsChanged, { scope, params: { model: 'draft-model' } });
    await allSettled(embeddingsClosed, { scope });
    settings = { ...settings, presets: settings.presets.map((preset) =>
      preset.id === 'one' ? { ...preset, model: 'other-tab-model', revision: 2 } : preset) };
    await allSettled(embeddingsOpened, { scope });
    assert.equal(scope.getState($embeddingDraft).model, 'draft-model');
    assert.equal(scope.getState($embeddingDirty), true);
    await allSettled(embeddingPresetControls.requested, { scope, params: { kind: 'update', id: 'one' } });
    assert.equal(submittedRevision, 1);
    assert.equal(scope.getState($embeddingDraft).model, 'draft-model');

    const apply = () => allSettled(embeddingPresetControls.requested, { scope, params: { kind: 'apply', id: 'two' } });
    await apply();
    assert.equal(scope.getState($embeddingDraft).model, 'draft-model');
    canApply = true;
    await apply();
    assert.equal(scope.getState($embeddingDraft).model, 'two-model');
    assert.equal(scope.getState($embeddingDirty), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chat streams reasoning separately, restores it, and sends the selected conversation history', async () => {
  const payloads: unknown[] = [];
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withSavedChats(async (input, init) => {
    assert.equal(input, '/api/llm/generate');
    assert.equal(init?.method, 'POST');
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('Accept'), 'text/event-stream');
    assert.equal(headers.get('X-Kuroko-Request'), '1');
    assert.equal(headers.get('X-Kuroko-Account'), String(user.id));
    payloads.push(JSON.parse(String(init?.body)));
    return new Response(payloads.length === 1 ? stream.readable : completed('Второй ответ.'), { headers: sseHeaders });
  });
  const scope = await openChat();
  const partial = Promise.withResolvers<void>();
  const thinking = Promise.withResolvers<void>();
  const unwatch = createWatch({
    scope, unit: $chatRows, fn: (rows) => {
      if (rows.at(-1)?.reasoningBlocks?.[0]?.text === 'Начинаю с приветствия.') thinking.resolve();
      if (rows.at(-1)?.text === 'При') partial.resolve();
    },
  });
  try {
    assert.deepEqual(scope.getState($chatRows), []);
    await allSettled(chatDraftChanged, { scope, params: '  Привет  ' });
    scopeBind(chatSendRequested, { scope })();
    await writer.write(encode(sse({ type: 'reasoning_delta', text: 'Начинаю с приветствия.' })));
    await thinking.promise;
    assert.equal(scope.getState($replyPhase), 'reasoning');
    assert.equal(scope.getState($chatRows).at(-1)?.text, '');
    const bytes = encode(': ping\r\n\r\n' + sse({ type: 'text_delta', text: 'При' }));
    const split = bytes.findIndex((byte) => byte > 127) + 1;
    await writer.write(bytes.subarray(0, split));
    await writer.write(bytes.subarray(split));
    await partial.promise;
    assert.notEqual(scope.getState($replyId), null);
    assert.equal(scope.getState($replyPhase), 'answer');
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), ['Привет', 'При']);

    await writer.write(encode(completed('Привет!', 'Начинаю с приветствия.')));
    void writer.close().catch(() => undefined);
    await allSettled(scope);
    assert.equal(scope.getState($replyId), null);
    const first = scope.getState($chatId);
    await allSettled(chatCreateRequested, { scope });
    const second = scope.getState($chatId);
    assert.notEqual(first, second);
    assert.deepEqual(scope.getState($chatRows), []);
    const reloaded = await openChat();
    assert.equal(reloaded.getState($chatId), second);
    await allSettled(chatOpenRequested, { scope: reloaded, params: first });
    assert.deepEqual(reloaded.getState($chatRows).map(({ text }) => text), ['Привет', 'Привет!']);
    assert.deepEqual(reloaded.getState($chatRows).at(-1)?.reasoningBlocks, [{ text: 'Начинаю с приветствия.', textOffset: 0 }]);
    await allSettled(chatDraftChanged, { scope: reloaded, params: 'Второй запрос' });
    await allSettled(chatSendRequested, { scope: reloaded });
    assert.deepEqual(reloaded.getState($chatRows).map(({ text }) => text), ['Привет', 'Привет!', 'Второй запрос', 'Второй ответ.']);
    assert.deepEqual(payloads, [
      { stream: true, includeReasoning: true, inputTokenBreakdown: true, messages: [{ role: 'user', content: 'Привет' }] },
      { stream: true, includeReasoning: true, inputTokenBreakdown: true, messages: [
        { role: 'user', content: 'Привет' }, { role: 'assistant', parts: [{ type: 'text', text: 'Привет!' }] },
        { role: 'user', content: 'Второй запрос' },
      ] },
    ]);
    await allSettled(chatOpenRequested, { scope: reloaded, params: second });
    assert.deepEqual(reloaded.getState($chatRows), []);
  } finally {
    unwatch();
    globalThis.fetch = originalFetch;
    void writer.abort().catch(() => undefined);
  }
});

test('chat regenerates only the last turn and keeps the previous answer if the replacement fails or stops', async () => {
  const originalFetch = globalThis.fetch;
  const requests: unknown[] = [];
  const initialInstruction = { role: 'system', content: 'Пиши кратко.' };
  const nextInstruction = { role: 'system', content: 'Добавь детали.' };
  let instruction: string | null = initialInstruction.content;
  const waiting = Promise.withResolvers<void>();
  globalThis.fetch = withSavedChats(async (input, init) => {
    assert.equal(input, '/api/llm/generate');
    requests.push(JSON.parse(String(init?.body)).messages);
    const error = { type: 'error', code: 'provider_unavailable' };
    if (requests.length === 2) return new Response(sse(error), { headers: sseHeaders });
    if (requests.length === 4) return new Response(sse({ type: 'text_delta', text: 'Черновик' }) + sse(error), { headers: sseHeaders });
    if (requests.length === 5) return new Promise((_, reject) => {
      const signal = init!.signal!;
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      waiting.resolve();
    });
    const text = requests.length === 1 ? 'Первый ответ' : requests.length === 3 ? 'Исходный ответ' : 'Новый ответ';
    return new Response(completed(text), { headers: sseHeaders });
  }, undefined, () => instruction);
  const scope = await openChat();
  const regenerate = (id: number) => allSettled(messageRegenerateRequested, { scope, params: id });
  try {
    await allSettled(chatDraftChanged, { scope, params: 'Первый запрос' });
    await allSettled(chatSendRequested, { scope });
    assert.deepEqual(requests[0], [initialInstruction, { role: 'user', content: 'Первый запрос' }]);
    assert.equal(scope.getState($chatActivity)[0]?.entries.find(({ kind }) => kind === 'instruction')?.details.instruction, initialInstruction.content);
    await allSettled(chatDraftChanged, { scope, params: 'Второй запрос' });
    await allSettled(chatSendRequested, { scope });
    await allSettled(chatDraftChanged, { scope, params: 'Несохранённый черновик' });
    assert.equal(scope.getState($chatRegenerateId), 3);
    await regenerate(2);
    assert.equal(requests.length, 2);
    instruction = nextInstruction.content;
    await regenerate(3);
    assert.equal(scope.getState($chatError), null);
    assert.equal(scope.getState($chatRegenerateId), 4);
    const original = scope.getState($chatRows);
    const activity = scope.getState($chatActivity);
    assert.equal(original.at(-1)?.text, 'Исходный ответ');

    await regenerate(4);
    assert.equal(scope.getState($chatError), 'provider_unavailable');
    assert.deepEqual(scope.getState($chatRows), original);
    assert.deepEqual(scope.getState($chatActivity), activity);

    scopeBind(messageRegenerateRequested, { scope })(4);
    await waiting.promise;
    assert.equal(scope.getState($chatRegenerateId), null);
    assert.equal(scope.getState($chatRows).at(-1)?.text, '');
    await allSettled(chatStopRequested, { scope });
    assert.deepEqual(scope.getState($chatRows), original);
    assert.deepEqual(scope.getState($chatActivity), activity);

    await regenerate(4);
    assert.deepEqual(scope.getState($chatRows).map(({ id, text }) => [id, text]), [
      [1, 'Первый запрос'], [2, 'Первый ответ'], [3, 'Второй запрос'], [4, 'Новый ответ'],
    ]);
    assert.deepEqual(scope.getState($chatActivity).map(({ promptId }) => promptId), [1, 3]);
    assert.equal(scope.getState($chatDraft), 'Несохранённый черновик');
    const history = [
      { role: 'user', content: 'Первый запрос' }, { role: 'assistant', parts: [{ type: 'text', text: 'Первый ответ' }] },
      { role: 'user', content: 'Второй запрос' },
    ];
    assert.deepEqual(requests[1], [initialInstruction, ...history]);
    assert.deepEqual(requests.slice(2), Array.from({ length: 4 }, () => [nextInstruction, ...history]));
    assert.deepEqual(scope.getState($chatActivity).map(({ entries }) =>
      entries.filter(({ kind }) => kind === 'instruction').map(({ details }) => details.instruction)),
    [[initialInstruction.content], [nextInstruction.content]]);
    assert.deepEqual(scope.getState($chatReplyVariants), { 4: { index: 1, total: 2 } });
    await allSettled(replyVariantRequested, { scope, params: { replyId: 4, index: 0 } });
    assert.deepEqual(scope.getState($chatRows), original);
    const reloaded = await openChat();
    assert.deepEqual(reloaded.getState($chatRows), original);
    assert.deepEqual(reloaded.getState($chatReplyVariants), { 4: { index: 0, total: 2 } });
    instruction = null;
    await allSettled(chatDraftChanged, { scope: reloaded, params: 'Продолжай' });
    await allSettled(chatSendRequested, { scope: reloaded });
    assert.deepEqual(requests.at(-1), [
      ...history, { role: 'assistant', parts: [{ type: 'text', text: 'Исходный ответ' }] }, { role: 'user', content: 'Продолжай' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chat stops the request, retains the visible answer and ignores late frames', async () => {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const originalFetch = globalThis.fetch;
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = withSavedChats(async (_input, init) => {
    signal = init?.signal;
    return new Response(stream.readable, { headers: sseHeaders });
  });
  const scope = await openChat();
  const partial = Promise.withResolvers<void>();
  const unwatch = createWatch({
    scope, unit: $chatRows, fn: (rows) => { if (rows.at(-1)?.text === 'Начало') partial.resolve(); },
  });
  try {
    await allSettled(chatDraftChanged, { scope, params: 'Привет' });
    scopeBind(chatSendRequested, { scope })();
    await writer.write(encode(sse({ type: 'text_delta', text: 'Начало' })));
    await partial.promise;
    scopeBind(chatHidden, { scope })();
    assert.equal(signal?.aborted, true);
    assert.equal(scope.getState($replyId), null);
    assert.equal(scope.getState($chatAnnouncement), 'chat.announcementStopped');

    await writer.write(encode(sse({ type: 'text_delta', text: ' и продолжение' }) + completed('Поздний ответ')));
    void writer.close().catch(() => undefined);
    await allSettled(scope);
    assert.equal(scope.getState($chatRows).at(-1)?.text, 'Начало');
    assert.equal(scope.getState($chatError), null);
    await allSettled(chatShown, { scope });
    const message = scope.getState($chatRows)[0]!;
    await allSettled(messageEditRequested, { scope, params: message.id });
    await allSettled(messageEditChanged, { scope, params: { id: message.id, text: '  Правка  ' } });
    await allSettled(messageEditSubmitted, { scope, params: message.id });
    assert.partialDeepStrictEqual(scope.getState($chatRows)[0], { text: 'Правка', edited: true });
    await allSettled(messageDeleteRequested, { scope, params: message.id });
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), ['Начало']);
    const reloaded = await openChat();
    assert.deepEqual(reloaded.getState($chatRows).map(({ text }) => text), ['Начало']);
  } finally {
    unwatch();
    globalThis.fetch = originalFetch;
    void writer.abort().catch(() => undefined);
  }
});

test('chat displays connection and stream errors and keeps partial text', async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = withSavedChats(async () => {
    if (++requests === 1) return Response.json({ code: 'missing_preset' }, { status: 404 });
    if (requests === 3) return new Response(sse({
      type: 'done', completion: { message: { role: 'assistant', parts: [{ type: 'text', text: 'Текст до лимита' }] }, finishReason: 'length' },
    }), { headers: sseHeaders });
    return new Response(sse({ type: 'text_delta', text: 'Начало' }) +
      sse({ type: 'error', code: 'provider_unavailable' }), { headers: sseHeaders });
  });
  const scope = await openChat();
  try {
    await allSettled(chatDraftChanged, { scope, params: 'Первое сообщение' });
    await allSettled(chatSendRequested, { scope });
    assert.equal(scope.getState($chatError), 'missing_preset');
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), ['Первое сообщение']);
    await allSettled(chatDraftChanged, { scope, params: 'Второе сообщение' });
    await allSettled(chatSendRequested, { scope });
    assert.equal(scope.getState($chatError), 'provider_unavailable');
    assert.equal(scope.getState($chatRows).at(-1)?.text, 'Начало');
    await allSettled(chatDraftChanged, { scope, params: 'Третье сообщение' });
    await allSettled(chatSendRequested, { scope });
    assert.equal(scope.getState($chatError), 'response_length');
    const reloaded = await openChat();
    assert.equal(reloaded.getState($chatRows).at(-1)?.text, 'Текст до лимита');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chat starts a new reasoning block after a tool batch and preserves its position', async () => {
  const originalFetch = globalThis.fetch;
  const presetId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const prompt = { role: 'user', content: 'Проведи боевой раунд' };
  const initiative = 'Бросаю инициативу. 🎲';
  const waitText = ' Смотрю результат.';
  const attack = 'Морвен ходит первой, бросаю атаку.';
  const roll = (text: string, expression: string) => ({
    role: 'assistant', parts: [
      { type: 'text', text },
      { type: 'toolCall', id: 'call_same', name: 'roll_dice', arguments: { rolls: { total: expression } } },
    ],
  });
  const first = roll(initiative, 'd1 + 6');
  first.parts.push({ type: 'text', text: waitText });
  const second = roll(attack, 'd1 + 16');
  const result = (total: number, rollId: string) => ({ role: 'tool', callId: 'call_same', content: { rollId, values: { total } } });
  const toolDone = (message: typeof first, reasoning: string) =>
    sse({ type: 'done', completion: { presetId, message, finishReason: 'tool_calls', reasoning } });
  const continuation = new TransformStream<Uint8Array, Uint8Array>();
  const writer = continuation.writable.getWriter();
  let requests = 0;
  globalThis.fetch = withSavedChats(async (input, init) => {
    assert.equal(input, '/api/llm/generate');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body.tools.map(({ name }: { name: string }) => name), ['roll_dice']);
    if (++requests === 1) {
      assert.deepEqual(body.messages, [prompt]);
      return new Response(sse({ type: 'reasoning_delta', text: 'Определю порядок ходов.' }) +
        sse({ type: 'text_delta', text: initiative + waitText }) + toolDone(first, 'Определю порядок ходов.'), { headers: sseHeaders });
    }
    assert.equal(body.presetId, presetId);
    assert.equal(body.toolChoice, 'auto');
    const expected = [prompt, first, result(7, 'call_same')];
    if (requests === 2) {
      assert.deepEqual(body.messages, expected);
      return new Response(continuation.readable, { headers: sseHeaders });
    }
    assert.equal(requests, 3);
    const recordId = body.messages[4].content.rollId;
    assert.notEqual(recordId, 'call_same');
    assert.deepEqual(body.messages, [...expected, second, result(17, recordId)]);
    return new Response(completed('Атака попала.'), { headers: sseHeaders });
  });
  const scope = await openChat();
  const secondThinking = Promise.withResolvers<void>();
  const unwatch = createWatch({ scope, unit: $chatRows, fn: (rows) => {
    if (rows.at(-1)?.reasoningBlocks?.at(-1)?.text === 'Сравню') secondThinking.resolve();
  } });
  try {
    await allSettled(toolSettingChanged, { scope, params: { id: 'roll_dice', enabled: true } });
    await allSettled(chatDraftChanged, { scope, params: prompt.content });
    scopeBind(chatSendRequested, { scope })();
    await writer.write(encode(sse({ type: 'reasoning_delta', text: 'Сравню' })));
    await secondThinking.promise;
    assert.equal(scope.getState($replyPhase), 'reasoning');
    const firstRound = initiative + waitText;
    const firstReasoning = { text: 'Определю порядок ходов.', textOffset: 0 };
    const secondReasoning = { text: 'Сравню', afterToolCallId: 'call_same', textOffset: firstRound.length };
    assert.deepEqual(scope.getState($chatRows).at(-1)?.reasoningBlocks, [firstReasoning, secondReasoning]);
    await writer.write(encode(sse({ type: 'reasoning_delta', text: ' инициативу.' }) +
      sse({ type: 'text_delta', text: attack }) + toolDone(second, 'Сравню инициативу.')));
    void writer.close().catch(() => undefined);
    await allSettled(scope);
    assert.equal(requests, 3);
    assert.equal(scope.getState($chatError), null);
    const reloaded = await openChat();
    const answer = reloaded.getState($chatRows).at(-1);
    assert.equal(answer?.text, `${firstRound}\n\n${attack}\n\nАтака попала.`);
    assert.deepEqual(answer.reasoningBlocks, [firstReasoning, { ...secondReasoning, text: 'Сравню инициативу.' }]);
    assert.deepEqual(answer.toolCalls?.map(({ textOffset }) => textOffset), [initiative.length, firstRound.length + 2 + attack.length]);
    assert.equal(new Set(answer.toolCalls?.map(({ id }) => id)).size, 2);

    const updatedWait = ' Проверяю бросок.';
    await allSettled(messageEditRequested, { scope: reloaded, params: answer.id });
    await allSettled(messageEditChanged, { scope: reloaded, params: { id: answer.id, index: 1, text: updatedWait } });
    await allSettled(messageEditSubmitted, { scope: reloaded, params: answer.id });
    const edited = reloaded.getState($chatRows).at(-1);
    assert.equal(edited?.text, `${initiative}${updatedWait}\n\n${attack}\n\nАтака попала.`);
    assert.equal(edited?.reasoningBlocks?.[1]?.textOffset, initiative.length + updatedWait.length);
  } finally {
    unwatch();
    globalThis.fetch = originalFetch;
    void writer.abort().catch(() => undefined);
  }
});

test('chat runs named subagents in parallel and restores their separate histories after reopening', async () => {
  const originalFetch = globalThis.fetch;
  const presetId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const agents = [
    { id: 'chronology', name: 'Хронолог', task: 'Проверь хронологию.', answer: 'Хронология последовательна.' },
    { id: 'dialogue', name: 'Редактор', task: 'Проверь диалоги.', answer: 'Вторая реплика длинная.' },
  ];
  const followUp = { name: 'хронолог', task: 'Уточни порядок событий.' };
  const followUpAnswer = 'Сначала утро, затем вечер.';
  const note = 'Уточнить, когда прозвучал звонок.';
  const calls = agents.map(({ id, name, task }) => ({ type: 'toolCall', id, name: 'subagent', arguments: { name, task } }));
  const results = agents.map(({ id, name, answer }) => ({ role: 'tool', callId: id, content: { answer, name } }));
  const first = agents[0]!;
  const workers = new Map(agents.map(({ name }) => [name, Promise.withResolvers<Response>()]));
  const started: string[] = [];
  const delegatedChatIds: string[] = [];
  const waiting = Promise.withResolvers<void>();
  const toolReply = (...parts: object[]) => new Response(sse({ type: 'done', completion: {
    presetId, message: { role: 'assistant', parts }, finishReason: 'tool_calls',
  } }), { headers: sseHeaders });
  let rounds = 0;
  globalThis.fetch = withSavedChats(async (input, init) => {
    const body = JSON.parse(String(init?.body));
    if (input === '/api/llm/delegate') {
      assert.equal(init?.method, 'POST');
      const { chatId, ...task } = body;
      delegatedChatIds.push(chatId);
      if (task.task === followUp.task) {
        assert.deepEqual(task, { ...followUp, history: [{ task: first.task, answer: first.answer, notes: [note] }] });
        return Response.json({ result: { answer: followUpAnswer, name: followUp.name } });
      }
      const agent = agents.find(({ name }) => name === task.name)!;
      assert.deepEqual(task, { name: agent.name, task: agent.task });
      started.push(agent.name);
      waiting.resolve();
      return workers.get(agent.name)!.promise;
    }
    assert.equal(input, '/api/llm/generate');
    switch (++rounds) {
      case 1:
        assert.deepEqual(body.tools.map(({ name }: { name: string }) => name), ['subagent']);
        return toolReply(...calls, { ...calls[0], id: 'duplicate', arguments: { ...followUp } });
      case 2:
        assert.equal(body.presetId, presetId);
        assert.deepEqual(body.messages.slice(-3, -1), results);
        assert.equal(body.messages.at(-1).isError, true);
        return new Response(completed('Порядок сцен верный.'), { headers: sseHeaders });
      case 3:
        assert.ok(!JSON.stringify(body.messages).includes(note));
        return toolReply({ ...calls[0], arguments: followUp });
      case 4:
        assert.deepEqual(body.messages.at(-1), { role: 'tool', callId: first.id, content: { answer: followUpAnswer, name: followUp.name } });
        return new Response(completed(followUpAnswer), { headers: sseHeaders });
      default:
        assert.fail('Unexpected main model request');
    }
  });
  try {
    const scope = await openChat();
    await allSettled(toolSettingChanged, { scope, params: { id: 'subagent', enabled: true } });
    await allSettled(chatDraftChanged, { scope, params: 'Проверь порядок сцен.' });
    const sending = allSettled(chatSendRequested, { scope });
    await Promise.race([waiting.promise, sending]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(rounds, 1);
    assert.deepEqual(started, agents.map(({ name }) => name));
    assert.deepEqual(scope.getState($activeSubagents), agents.map(({ id, name }) => ({ id, name })));
    assert.equal(scope.getState($replyPhase), 'subagent');
    assert.equal(scope.getState($chatAnnouncement), 'chat.subagentsWorking');
    workers.get(first.name)!.resolve(Response.json({
      result: { answer: first.answer, name: first.name },
      toolCalls: [{ id: 'worker-note', name: 'scratchpad', arguments: { text: note }, result: { recorded: true } }],
    }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(rounds, 1);
    assert.deepEqual(scope.getState($activeSubagents).map(({ name }) => name), [agents[1]!.name]);
    for (const { name, answer } of agents.slice(1)) workers.get(name)!.resolve(Response.json({ result: { answer, name } }));
    await sending;
    assert.equal(scope.getState($replyPhase), null);
    const reloaded = await openChat();
    assert.equal(reloaded.getState($chatRows).at(-1)?.text, 'Порядок сцен верный.');
    await allSettled(chatDraftChanged, { scope: reloaded, params: 'Вернись к Хронологу.' });
    await allSettled(chatSendRequested, { scope: reloaded });
    assert.equal(reloaded.getState($chatRows).at(-1)?.text, followUpAnswer);
    assert.ok(scope.getState($chatId));
    assert.deepEqual(delegatedChatIds, [scope.getState($chatId), scope.getState($chatId), reloaded.getState($chatId)]);
    assert.equal(rounds, 4);
  } finally {
    for (const { name, answer } of agents) workers.get(name)!.resolve(Response.json({ result: { answer, name } }));
    globalThis.fetch = originalFetch;
  }
});

test('account tool settings control chat declarations and keep full dice traces in saved history', async () => {
  const originalFetch = globalThis.fetch;
  const presetId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const echoArgs = { text: 'Проверка 🐸' };
  const echo = { type: 'toolCall', id: 'echo-1', name: 'test_echo', arguments: echoArgs };
  const dice = { type: 'toolCall', id: 'dice-1', name: 'roll_dice', arguments: { sides: 20 } };
  const invalid = { ...dice, id: 'dice-2', arguments: { sides: 0 } };
  const batch = { ...dice, id: 'dice-3', arguments: { purpose: 'Проверка', rolls: { base: 'd1', total: 'if($base == 1,$base + 4,d20)' } } };
  const intro = 'Проверю инструменты. 🎲';
  const between = 'Теперь броски.';
  const editedIntro = 'Проверю ещё раз. 🐸';
  const editedBetween = 'Теперь повторю броски.';
  const toolRequest = {
    role: 'assistant', parts: [{ type: 'text', text: intro }, echo, { type: 'text', text: between }, dice, invalid, batch],
    openrouterReasoning: [{ type: 'reasoning.encrypted', data: 'signed-data' }],
  };
  const prompt = { role: 'user', content: 'Вызови test_echo и брось кубики' };
  const followUp = { role: 'user', content: 'Что выпало на d20?' };
  let roll = 0;
  let requests = 0;
  globalThis.fetch = withSavedChats(async (input, init) => {
    assert.equal(input, '/api/llm/generate');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, true);
    requests++;
    if (requests === 3) {
      assert.deepEqual(body.tools.map(({ name }: { name: string }) => name), ['roll_dice']);
      assert.deepEqual(body.messages[0], prompt);
      const previousText = body.messages[1].parts[0].text as string;
      const ordered = [editedIntro, 'test_echo', editedBetween, `roll_dice({"sides":20}) returned {"rollId":"dice-1","sides":20,"roll":${roll}}`, 'Готово'];
      let position = -1;
      for (const fragment of ordered) {
        const next = previousText.indexOf(fragment);
        assert.ok(next > position, fragment);
        position = next;
      }
      assert.ok(body.messages[1].parts[0].text.includes('returned {"rollId":"dice-3","values":{"base":1,"total":5}}'));
      assert.ok(!body.messages[1].parts[0].text.includes('schemaVersion'));
      assert.deepEqual(body.messages[2], followUp);
      return new Response(completed(`${roll}`), { headers: sseHeaders });
    }
    assert.deepEqual(body.tools.map(({ name }: { name: string }) => name), ['roll_dice', 'test_echo']);
    if (requests === 1) {
      assert.deepEqual(body.messages, [prompt]);
      assert.equal(body.presetId, undefined);
      return new Response(sse({ type: 'text_delta', text: intro }) + sse({ type: 'text_delta', text: between }) + sse({
        type: 'done', completion: { presetId, message: toolRequest, finishReason: 'tool_calls' },
      }), { headers: sseHeaders });
    }
    assert.equal(body.presetId, presetId);
    assert.equal(body.toolChoice, 'auto');
    const [, , echoResult, diceResult, invalidResult, batchResult] = body.messages;
    roll = diceResult.content.roll;
    assert.ok(Number.isInteger(roll) && roll >= 1 && roll <= 20);
    assert.deepEqual(body.messages.slice(0, 2), [prompt, toolRequest]);
    assert.deepEqual(echoResult, { role: 'tool', callId: echo.id, content: echoArgs });
    assert.deepEqual(diceResult, { role: 'tool', callId: dice.id, content: { rollId: dice.id, sides: 20, roll } });
    assert.deepEqual(invalidResult, { role: 'tool', callId: invalid.id, content: 'Set sides to an integer between 2 and 1000.', isError: true });
    assert.deepEqual(batchResult, { role: 'tool', callId: batch.id, content: { rollId: batch.id, values: { base: 1, total: 5 } } });
    return new Response(completed('Готово'), { headers: sseHeaders });
  });
  try {
    const scope = await openChat();
    assert.deepEqual(scope.getState($enabledTools), []);
    await allSettled(toolSettingChanged, { scope, params: { id: 'roll_dice', enabled: true } });
    await allSettled(toolSettingChanged, { scope, params: { id: 'test_echo', enabled: true } });
    await allSettled(chatDraftChanged, { scope, params: prompt.content });
    await allSettled(chatSendRequested, { scope });
    assert.equal(requests, 2);
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), [prompt.content, `${intro}${between}\n\nГотово`]);
    const reloaded = await openChat();
    assert.deepEqual(reloaded.getState($enabledTools), ['roll_dice', 'test_echo']);
    const toolCalls = reloaded.getState($chatRows).at(-1)?.toolCalls;
    assert.partialDeepStrictEqual(toolCalls?.slice(0, 3), [
      { id: echo.id, name: echo.name, arguments: echo.arguments, result: echoArgs, textOffset: intro.length },
      { id: dice.id, name: dice.name, arguments: dice.arguments, result: { rollId: dice.id, sides: 20, roll }, textOffset: intro.length + between.length },
      { id: invalid.id, name: invalid.name, arguments: invalid.arguments, result: 'Set sides to an integer between 2 and 1000.', isError: true,
        textOffset: intro.length + between.length },
    ]);
    assert.partialDeepStrictEqual(toolCalls?.[3], {
      id: batch.id, textOffset: intro.length + between.length,
      result: { schemaVersion: 3, purpose: 'Проверка', values: { base: 1, total: 5 }, details: [{ dice: [{ results: [1] }] }] },
      modelResult: { rollId: batch.id, values: { base: 1, total: 5 } },
    });
    const id = reloaded.getState($chatRows).at(-1)!.id;
    await allSettled(messageEditRequested, { scope: reloaded, params: id });
    await allSettled(messageEditChanged, { scope: reloaded, params: { id, index: 0, text: `  ${editedIntro}` } });
    await allSettled(messageEditChanged, { scope: reloaded, params: { id, index: 1, text: editedBetween } });
    await allSettled(messageEditSubmitted, { scope: reloaded, params: id });
    const afterEdit = await openChat();
    const updated = afterEdit.getState($chatRows).at(-1)!;
    assert.equal(updated.text, `${editedIntro}${editedBetween}\n\nГотово`);
    assert.equal(updated.edited, true);
    assert.deepEqual(updated.toolCalls?.map(({ textOffset }) => textOffset), [
      editedIntro.length, ...Array(3).fill(editedIntro.length + editedBetween.length),
    ]);
    await allSettled(toolSettingChanged, { scope: afterEdit, params: { id: 'test_echo', enabled: false } });
    await allSettled(chatDraftChanged, { scope: afterEdit, params: followUp.content });
    await allSettled(chatSendRequested, { scope: afterEdit });
    assert.equal(requests, 3);
    assert.equal(afterEdit.getState($chatRows).at(-1)?.text, `${roll}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('scratchpad notes carry across rounds and later turns after reopening the chat', async () => {
  const originalFetch = globalThis.fetch;
  const presetId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const notes = ['Проверить время звонка.\nСопоставить с показаниями.', 'Свидетель услышал звонок до полуночи.'];
  const calls = notes.map((text, index) => ({ type: 'toolCall', name: 'scratchpad', id: `note-${index}`, arguments: { text } }));
  const callTool = (index: number) => new Response(sse({
    type: 'done', completion: { presetId, message: { role: 'assistant', parts: [calls[index]] }, finishReason: 'tool_calls' },
  }), { headers: sseHeaders });
  const answer = 'Свидетель ждёт у двери.';
  let requests = 0;
  globalThis.fetch = withSavedChats(async (input, init) => {
    assert.equal(input, '/api/llm/generate');
    const { messages, tools } = JSON.parse(String(init?.body));
    const round = ++requests;
    assert.deepEqual(tools?.map(({ name }: { name: string }) => name), round === 4 ? undefined : ['scratchpad']);
    switch (round) {
      case 1: return callTool(0);
      case 2:
      case 3: {
        const call = calls[round - 2]!;
        assert.deepEqual(messages.at(-2).parts, [call]);
        assert.deepEqual(messages.at(-1), { role: 'tool', callId: call.id, content: { recorded: true } });
        return round === 2 ? callTool(1) : new Response(completed(answer), { headers: sseHeaders });
      }
      case 4: {
        const previous = messages[1].parts[0].text;
        assert.equal(messages[1].role, 'assistant');
        assert.ok(previous.includes('keep out of the visible answer'));
        assert.ok(notes.every((note) => previous.includes(JSON.stringify(note))));
        assert.ok(previous.endsWith(answer));
        return new Response(completed('Дверь открывается.'), { headers: sseHeaders });
      }
      default: assert.fail('Unexpected generation request');
    }
  });
  try {
    const scope = await openChat();
    await allSettled(toolSettingChanged, { scope, params: { id: 'scratchpad', enabled: true } });
    await allSettled(chatDraftChanged, { scope, params: 'Продолжи сцену.' });
    await allSettled(chatSendRequested, { scope });
    assert.equal(requests, 3);
    const reloaded = await openChat();
    const reply = reloaded.getState($chatRows).at(-1)!;
    assert.equal(reply.text, answer);
    assert.deepEqual(reply.toolCalls?.map(({ arguments: args }) => args.text), notes);
    await allSettled(toolSettingChanged, { scope: reloaded, params: { id: 'scratchpad', enabled: false } });
    await allSettled(chatDraftChanged, { scope: reloaded, params: 'Что дальше?' });
    await allSettled(chatSendRequested, { scope: reloaded });
    assert.equal(requests, 4);
    assert.equal(reloaded.getState($chatRows).at(-1)?.text, 'Дверь открывается.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chat sends compact results and reads full traces on demand from this turn and from saved history', async () => {
  const originalFetch = globalThis.fetch;
  const presetId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const loadingTools = ['roll_dice', 'resolveCheck', 'getRollDetails'] as const;
  const rolled = { type: 'toolCall', id: 'pool', name: 'roll_dice', arguments: { rolls: { group: '100d1' } } };
  const detailed = { type: 'toolCall', id: 'direct', name: 'roll_dice', arguments: { rolls: ['d1'], details: true } };
  const checked = { type: 'toolCall', id: 'check', name: 'resolveCheck', arguments: {
    profile: 'standard', sides: 12, target: 1, mode: 'advantage', damage: { normal: 'd1 + 3' },
  } };
  const read = { type: 'toolCall', id: 'read', name: 'getRollDetails', arguments: { rollIds: ['check', 'missing', 'pool'] } };
  const callTools = (...parts: object[]) => new Response(sse({
    type: 'done', completion: { presetId, message: { role: 'assistant', parts }, finishReason: 'tool_calls' },
  }), { headers: sseHeaders });
  let requests = 0;
  let previousDetails: unknown;
  let checkFace: number;
  globalThis.fetch = withSavedChats(async (input, init) => {
    assert.equal(input, '/api/llm/generate');
    const { messages, tools } = JSON.parse(String(init?.body));
    assert.deepEqual(tools.map(({ name }: { name: string }) => name), loadingTools);
    assert.ok(tools.find(({ name }: { name: string }) => name === 'resolveCheck')?.parameters.properties.sides);
    switch (++requests) {
      case 1: return callTools(rolled, checked, detailed);
      case 2: {
        const [, , dice, check, direct] = messages;
        assert.deepEqual(dice.content, { rollId: 'pool', values: { group: 100 } });
        assert.equal(check.content.rollId, 'check');
        assert.equal(check.content.damage, 4);
        assert.equal(check.content.dice, undefined);
        assert.equal(check.content.check.margin, undefined);
        assert.deepEqual(direct.content.details[0].dice[0].results, [1]);
        checkFace = check.content.check.natural;
        return callTools(read);
      }
      case 3: {
        const { rolls } = messages.at(-1).content;
        assert.deepEqual(rolls.map(({ rollId }: { rollId: string }) => rollId), ['check', 'missing', 'pool']);
        assert.equal(rolls[0].result.check.natural, checkFace);
        assert.equal(rolls[0].result.rules.sides, 12);
        const pool = rolls[0].result.dice.details[0].dice[0];
        assert.equal(pool.sides, 12);
        assert.equal(pool.results.length, 2);
        assert.equal(rolls[1].error.code, 'not_found');
        assert.deepEqual(rolls[2].result.details[0].dice[0].results, Array(100).fill(1));
        previousDetails = rolls;
        return new Response(completed('Броски проверены.'), { headers: sseHeaders });
      }
      case 4: {
        const prior = messages[1].parts[0].text as string;
        assert.ok(prior.includes('getRollDetails'));
        assert.ok(prior.includes('returned {"rollId":"direct","values":[1]}'));
        assert.ok(!prior.includes('schemaVersion') && !prior.includes('observations'));
        return callTools(read);
      }
      case 5:
        assert.deepEqual(messages.at(-1).content.rolls, previousDetails);
        return new Response(completed('Подтверждено.'), { headers: sseHeaders });
      case 6:
        assert.equal(messages.length, 1);
        return callTools(read);
      case 7:
        assert.deepEqual(messages.at(-1).content.rolls.map(({ error }: { error: { code: string } }) => error.code),
          ['not_found', 'not_found', 'not_found']);
        return new Response(completed('В этом чате бросков нет.'), { headers: sseHeaders });
      default: throw new Error('Unexpected generation request');
    }
  });
  try {
    const scope = await openChat();
    for (const id of loadingTools) await allSettled(toolSettingChanged, { scope, params: { id, enabled: true } });
    await allSettled(chatDraftChanged, { scope, params: 'Брось и проверь результат.' });
    await allSettled(chatSendRequested, { scope });
    assert.equal(scope.getState($chatRows).at(-1)?.text, 'Броски проверены.');
    const reloaded = await openChat();
    await allSettled(chatDraftChanged, { scope: reloaded, params: 'Покажи прошлые броски.' });
    await allSettled(chatSendRequested, { scope: reloaded });
    assert.equal(reloaded.getState($chatRows).at(-1)?.text, 'Подтверждено.');
    await allSettled(chatCreateRequested, { scope: reloaded });
    await allSettled(chatDraftChanged, { scope: reloaded, params: 'Проверь историю другого чата.' });
    await allSettled(chatSendRequested, { scope: reloaded });
    assert.equal(reloaded.getState($chatRows).at(-1)?.text, 'В этом чате бросков нет.');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chat keeps text typed during initial loading and waits for a successful tool settings retry', async () => {
  const originalFetch = globalThis.fetch;
  const list = Promise.withResolvers<Response>();
  let rejectTools = true;
  let requests = 0;
  const saved = withSavedChats(async () => {
    requests++;
    return new Response(completed('Ответ'), { headers: sseHeaders });
  });
  globalThis.fetch = ((input, init) => {
    if (input === '/api/settings/tools') {
      return Promise.resolve(rejectTools ? Response.json({ code: 'server_error' }, { status: 503 }) : Response.json({ enabled: [] }));
    }
    if (input === '/api/chats' && init?.method === 'GET') return list.promise;
    return saved(input, init);
  }) as typeof fetch;
  try {
    const scope = fork();
    await allSettled(toolsInitialized, { scope });
    await allSettled(sessionUserReceived, { scope, params: user });
    scopeBind(chatShown, { scope })();
    scopeBind(chatDraftChanged, { scope })('Черновик до загрузки');
    list.resolve(Response.json([]));
    await allSettled(scope);
    assert.equal(scope.getState($chatDraft), 'Черновик до загрузки');
    assert.equal(scope.getState($chatCanSend), false);
    await allSettled(chatSendRequested, { scope });
    assert.equal(requests, 0);
    rejectTools = false;
    await allSettled(toolSettingsRetried, { scope });
    assert.equal(scope.getState($chatCanSend), true);
    await allSettled(chatSendRequested, { scope });
    assert.equal(requests, 1);
    assert.deepEqual(scope.getState($chatRows).map(({ text }) => text), ['Черновик до загрузки', 'Ответ']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('new chats inherit the current realm while the library can select a different realm', async () => {
  const originalFetch = globalThis.fetch;
  const requests: (ChatCreateRequest | undefined)[] = [];
  const saved = withSavedChats(async () => { throw new Error('Unexpected generation'); });
  globalThis.fetch = ((input, init) => {
    if (input === '/api/chats' && init?.method === 'POST') {
      requests.push(init.body ? JSON.parse(String(init.body)) as ChatCreateRequest : undefined);
    }
    return saved(input, init);
  }) as typeof fetch;
  try {
    const scope = await openChat();
    const plain = scope.getState($chatId);
    await allSettled(realmChatCreateRequested, { scope, params: 'first-realm' });
    const first = scope.getState($chatId);
    await allSettled(chatCreateRequested, { scope });
    const next = scope.getState($chatId);
    assert.notEqual(next, first);
    assert.equal(requests.at(-1)?.id, next);
    assert.deepEqual(new Set(scope.getState($savedChatList).map(({ id }) => id)), new Set([first, next]));
    assert.equal(scope.getState($unlinkedChat)?.id, plain);

    await allSettled(realmChatCreateRequested, { scope, params: 'second-realm' });
    const secondRealmChat = scope.getState($chatId);
    assert.deepEqual(scope.getState($savedChatList).map(({ id }) => id), [secondRealmChat]);
    await allSettled(chatOpenRequested, { scope, params: plain });
    assert.deepEqual(scope.getState($savedChatList).map(({ id }) => id), [plain]);
    assert.equal(scope.getState($unlinkedChat), null);
    await allSettled(chatCreateRequested, { scope });
    assert.deepEqual(requests.map((body) => body?.realmId), [undefined, 'first-realm', 'first-realm', 'second-realm', undefined]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('opening a specific chat before visiting the chat screen also loads the saved chat menu', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = withSavedChats(async () => { throw new Error('Unexpected generation'); });
  try {
    const existing = await openChat();
    const first = existing.getState($chatId);
    await allSettled(chatCreateRequested, { scope: existing });
    const second = existing.getState($chatId);

    const scope = fork();
    await allSettled(sessionUserReceived, { scope, params: user });
    scopeBind(chatOpenRequested, { scope })(first);
    await allSettled(chatShown, { scope });

    assert.equal(scope.getState($chatId), first);
    assert.deepEqual(new Set(scope.getState($savedChatList).map(({ id }) => id)), new Set([first, second]));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chat recovers a send to a deleted conversation and keeps its text when opening another chat', async () => {
  const originalFetch = globalThis.fetch;
  let deleted: string | undefined;
  const saved = withSavedChats(async () => { throw new Error('Unexpected generation'); });
  globalThis.fetch = ((input, init) => input === `/api/chats/${deleted}`
    ? Promise.resolve(Response.json({ code: 'chat_not_found' }, { status: 404 })) : saved(input, init)) as typeof fetch;
  try {
    const scope = await openChat();
    const existing = scope.getState($chatId);
    await allSettled(chatCreateRequested, { scope });
    deleted = scope.getState($chatId);
    await allSettled(chatDraftChanged, { scope, params: 'Сохранить сообщение' });
    await allSettled(chatSendRequested, { scope });
    assert.equal(scope.getState($chatMissing), true);
    assert.equal(scope.getState($chatLocked), false);
    assert.equal(scope.getState($chatDraft), 'Сохранить сообщение');
    assert.ok(scope.getState($chats).every(({ id }) => id !== deleted));
    await allSettled(chatOpenRequested, { scope, params: existing });
    assert.equal(scope.getState($chatId), existing);
    assert.equal(scope.getState($chatDraft), 'Сохранить сообщение');
    assert.equal(scope.getState($chatMissing), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('instructions keeps a dirty draft on re-entry and resets it when the account session ends', async () => {
  const originalFetch = globalThis.fetch;
  let loads = 0;
  const preset = { id: 'first', name: 'Стиль', text: 'Сохранённая инструкция', revision: 0 };
  const fresh = { ...preset, id: 'second', name: 'Другой стиль', text: 'Новая версия', revision: 1 };
  globalThis.fetch = (async (input, init) => {
    const root = '/api/settings/instructions';
    if (input === root + '/presets/first') {
      assert.equal(init?.method, 'PUT');
      assert.deepEqual(JSON.parse(String(init?.body)), { text: 'Черновик инструкции', revision: 0 });
      return Response.json({ code: 'preset_conflict' }, { status: 409 });
    }
    assert.equal(input, root);
    loads++;
    return Response.json({ activePresetId: 'first', presets: [preset, fresh] });
  }) as typeof fetch;
  try {
    const scope = fork();
    await allSettled(sessionUserReceived, { scope, params: user });
    await allSettled(instructionsOpened, { scope });
    assert.equal(scope.getState($instructionDirty), false);
    await allSettled(instructionSectionEdited, { scope, params: { kind: 'update', id: 'base', patch: { text: 'Черновик инструкции' } } });
    assert.equal(scope.getState($instructionDirty), true);
    await allSettled(instructionsOpened, { scope });
    assert.equal(loads, 1);
    const stale = await allSettled(changeInstructionFx, { scope, params: { kind: 'update', id: 'first' } });
    assert.equal(stale.status, 'fail');
    assert.partialDeepStrictEqual(scope.getState($instructions), { status: 'ready',
      draft: { sections: [{ type: 'base', id: 'base', text: 'Черновик инструкции' }], revision: 0 } });
    await allSettled(changeInstructionFx, { scope, params: { kind: 'apply', id: fresh.id } });
    await allSettled(instructionsOpened, { scope });
    assert.partialDeepStrictEqual(scope.getState($instructions), { status: 'ready', data: { activePresetId: preset.id },
      draft: { baseId: fresh.id, sections: [{ type: 'base', id: 'base', text: fresh.text }], revision: fresh.revision } });
    assert.equal(scope.getState($instructionDirty), false);
    await allSettled(sessionEndRequested, { scope, params: { session: scope.getState($activeSession)! } });
    assert.deepEqual(scope.getState($instructions), { status: 'idle' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('late saves in either editor leave a new session for the same account intact', async () => {
  const agent: SavedAgent = {
    id: 'agent', name: 'Летописец', description: 'Сверяет записи.', instructions: 'Сверяй даты.', tools: [], revision: 0, enabled: true,
  };
  const realm: SavedRealm = {
    id: 'realm', createdAt: 1, updatedAt: 1, revision: 0,
    realm: { specVersion: '0.1.0', id: 'realm-card', title: 'Мир', base: 'Текст мира' },
  };
  const oldAgentWrite = Promise.withResolvers<Response>();
  const oldRealmWrite = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    if (input === '/api/agents') return Response.json([agent]);
    if (input === '/api/realms/realm' && init?.method === 'GET') return Response.json(realm);
    if (init?.method === 'PUT') {
      if (init.signal) signals.push(init.signal);
      if (input === '/api/agents/agent') return oldAgentWrite.promise;
      if (input === '/api/realms/realm') return oldRealmWrite.promise;
    }
    throw new Error('Unexpected request: ' + String(input));
  }) as typeof fetch;
  try {
    const scope = fork();
    await allSettled(sessionUserReceived, { scope, params: user });
    await allSettled(agentsOpened, { scope });
    await allSettled(agentEditorOpened, { scope, params: agent });
    await allSettled(realmEditorOpened, { scope, params: realm.id });

    scopeBind(agentDraftChanged, { scope })({ name: 'Первый черновик агента' });
    scopeBind(realmEditorDraftChanged, { scope })({ patch: { title: 'Первый черновик мира' } });
    scopeBind(agentSaveRequested, { scope })();
    scopeBind(realmEditorActionRequested, { scope })('save');
    assert.equal(signals.length, 2);
    assert.equal(scope.getState($agentEditor)?.status, 'saving');
    assert.partialDeepStrictEqual(scope.getState($realmEditor), { saving: true });

    scopeBind(sessionEndRequested, { scope })({ session: scope.getState($activeSession)! });
    assert.ok(signals.every((signal) => signal.aborted));
    assert.equal(scope.getState($agentEditor), null);
    assert.equal(scope.getState($realmEditor), null);
    scopeBind(sessionUserReceived, { scope })(user);
    scopeBind(agentEditorOpened, { scope })(agent);
    scopeBind(agentDraftChanged, { scope })({ name: 'Новый черновик агента' });
    const loaded = Promise.withResolvers<void>();
    const stopWatching = createWatch({ scope, unit: $realmEditor, fn: (editor) => {
      if (editor?.status === 'ready') loaded.resolve();
    } });
    scopeBind(realmEditorOpened, { scope })(realm.id);
    await loaded.promise;
    stopWatching();
    scopeBind(realmEditorDraftChanged, { scope })({ patch: { title: 'Новый черновик мира' } });

    oldAgentWrite.resolve(Response.json({ ...agent, name: 'Старый результат', revision: 1 }));
    oldRealmWrite.resolve(Response.json({ ...realm, revision: 1, realm: { ...realm.realm, title: 'Старый результат' } }));
    await allSettled(scope);
    assert.partialDeepStrictEqual(scope.getState($agentEditor), { status: 'idle', draft: { name: 'Новый черновик агента' } });
    assert.deepEqual(scope.getState($agentLibrary).agents, []);
    assert.partialDeepStrictEqual(scope.getState($realmEditor), { status: 'ready', saving: false, draft: { title: 'Новый черновик мира' } });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('processing an avatar cannot apply a result to an editor in a later session', async () => {
  const oldAvatar = Promise.withResolvers<string>();
  const newAvatar = Promise.withResolvers<string>();
  const scope = fork({ handlers: [[processRealmAvatarFx, ({ file }: { file: File }) => file.name === 'old.png' ? oldAvatar.promise : newAvatar.promise]] });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(realmEditorCreated, { scope, params: undefined });
  scopeBind(realmAvatarSelected, { scope })({ file: new File([], 'old.png') });
  assert.equal(scope.getState($realmAvatarOperation)?.status, 'processing');
  scopeBind(sessionEndRequested, { scope })({ session: scope.getState($activeSession)! });
  scopeBind(sessionUserReceived, { scope })({ id: 2, username: 'Сэм' });
  scopeBind(realmEditorCreated, { scope })(undefined);
  assert.equal(scope.getState($realmAvatarOperation), null);
  scopeBind(realmEditorDraftChanged, { scope })({ patch: { characters: [{ id: 'hero', title: 'Герой', content: 'Текст' }] } });
  scopeBind(realmAvatarSelected, { scope })({ file: new File([], 'new.png'), characterId: 'hero' });
  oldAvatar.resolve('old-avatar');
  newAvatar.resolve('new-avatar');
  await allSettled(scope);
  const editor = scope.getState($realmEditor);
  assert.ok(editor?.status === 'ready');
  assert.equal(editor.draft.avatar, undefined);
  assert.equal(editor.draft.characters?.[0]?.avatar, 'new-avatar');
  assert.equal(scope.getState($realmAvatarOperation), null);
});

test('temporary agent tool drafts survive a settings refresh and reset to inherited tools', async () => {
  const scope = fork({ handlers: [[loadToolSettingsFx, () => ({ enabled: ['roll_dice'] })]] });
  await allSettled(toolsInitialized, { scope });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(temporaryAgentToolsChanged, { scope, params: ['test_echo'] });
  await allSettled(toolManagerOpened, { scope });
  assert.deepEqual(scope.getState($temporaryAgentToolsSelection), { configured: false, dirty: true, selection: ['test_echo'] });
  await allSettled(temporaryAgentToolsResetRequested, { scope });
  assert.deepEqual(scope.getState($temporaryAgentToolsSelection), { configured: false, dirty: false, selection: ['roll_dice'] });
});

test('a template preview retries a failed query and aborts when its dialog closes', async () => {
  const originalFetch = globalThis.fetch;
  const pending = Promise.withResolvers<Response>();
  let calls = 0;
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = (async (path, init) => {
    assert.equal(path, '/api/settings/instructions/preview');
    signal = init?.signal;
    if (++calls === 1) return Response.json({ code: 'server_error' }, { status: 503 });
    return pending.promise;
  }) as typeof fetch;
  try {
    const scope = fork();
    await allSettled(sessionUserReceived, { scope, params: user });
    await allSettled(templatePreview.requested, { scope, params: { dialog: 'preview', input: { text: 'Черновик', chatTitle: 'Сцена', gmMode: false } } });
    assert.partialDeepStrictEqual(scope.getState(templatePreview.$state), { status: 'error', code: 'server_error' });
    scopeBind(templatePreview.retried, { scope })('preview');
    assert.equal(calls, 2);
    scopeBind(templatePreview.closed, { scope })('preview');
    assert.ok(signal?.aborted);
    pending.resolve(Response.json({ text: 'Поздний результат' }));
    await allSettled(scope);
    assert.equal(scope.getState(templatePreview.$state), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
