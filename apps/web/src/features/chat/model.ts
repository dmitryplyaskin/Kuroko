import { $i18n, type MessageKey } from '../../shared/i18n/i18n';
import { notifications } from '@mantine/notifications';
import { combine, createEffect, createEvent, createStore, merge, sample, scopeBind, type StoreValue } from 'effector';
import {
  chatReplyPrompt, chatTitleLimit, readChatTitle, type ChatActivityEntry, type ChatActivityTurn, type ChatCopyRequest, type ChatCreateRequest, type ChatReasoningBlock, type ChatReplyVariantSelection,
  type ChatLogTokenBreakdowns, type ChatReplyVariants, type ChatSnapshot, type ChatSummary, type ChatTokenCount, type ChatToolCall, type ChatVariable, type ChatVariableChange, type SavedChat,
} from '@kuroko/contracts/chat';
import type { ToolId } from '@kuroko/contracts/tools';
import { acceptsVariableValue, isVariableValue, variableFormat } from '@kuroko/contracts/variables';
import { createChatActivity } from '@kuroko/tool-runtime/chatActivity';
import { abortFx } from '../../shared/async/abort';
import { downloadFile } from '../../shared/browser/download';
import { newLocalId } from '../../shared/browser/id';
import { ApiError, errorCode, type ErrorCode } from '../../shared/http/api';
import { notify } from '../../shared/notifications/notifications';
import { inActiveSession, $activeSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { $selectedPersona, personaSelectionApplied, runPersonaSelectionChange } from '../personas/selectionModel';
import { $enabledTools, $toolSettingsReady } from '../tools/model';
import { chatApi, streamChatReply, type ChatReplyDelta } from './chatApi';
import { editMessageText, hasMessageContent, messageDraftTexts, type ActiveSubagent, type Message, type ReplyPhase } from './message';

type Generation = { session: ActiveSession; controller: AbortController; enabledTools: readonly ToolId[] };
type Reply = {
  generation: Generation;
  message: Message;
  activity: ChatActivityEntry[];
  replaceId?: number;
  activeSubagents?: readonly ActiveSubagent[];
  reasoningActive?: boolean;
};
export type ChatEntry = { id: string; tab: 'chat' | 'log' };
type Navigation = { session: ActiveSession; action: 'initial' | 'create' | 'open'; id?: string; tab?: ChatEntry['tab']; keepDraft?: boolean; loadList?: boolean; realm?: ChatCreateRequest };
type Save = { session: ActiveSession; id: string; revision: number } & (
  (Omit<ChatSnapshot, 'revision'> & { reply?: Reply; draftToRecover?: string; preparation?: AbortController; selection?: never; variable?: never }) |
  { reply?: never; selection: ChatReplyVariantSelection; variable?: never; preparation?: never } |
  { reply?: never; selection?: never; variable: ChatVariableChange; preparation?: never }
);
type ChatManagement = { id: string; action: 'rename'; title: string } | { id: string; action: 'delete'; revision: number } | { id: string; action: 'export' } |
  { id: string; action: 'copy'; request: ChatCopyRequest };

export const chatShown = createEvent();
export const chatHidden = createEvent();
export const chatDraftChanged = createEvent<string>();
export const chatSendRequested = createEvent();
export const chatPreparedSendRequested = createEvent<string | import('./extensions').ChatInputSelection>();
export const chatDraftTranslationRequested = createEvent<string | import('./extensions').ChatInputSelection>();
export const chatDraftRestored = createEvent();
export const chatStopRequested = createEvent();
export const chatCreateRequested = createEvent();
export const realmChatCreateRequested = createEvent<string>();
export const chatOpenRequested = createEvent<string>();
export const chatInstructionBindingSaved = createEvent<string>();
export const chatLogOpenRequested = createEvent<string>();
export type ChatManagementSurface = 'chat' | 'history';
type ManagementDialog = { kind: 'list' } | {
  kind: 'rename' | 'delete'; chat: ChatSummary; surface?: ChatManagementSurface; fromList?: boolean;
};
const chatManagementRequested = createEvent<ChatManagement>();
export const chatCopyRequested = createEvent<ChatSummary>();
export const chatExportRequested = createEvent<string>();
export const chatManagementDialogOpened = createEvent<ManagementDialog>();
export const chatManagementDialogClosed = createEvent();
export const chatRenameChanged = createEvent<string>();
export const chatRenameSubmitted = createEvent();
export const chatDeleteConfirmed = createEvent();
export const chatLoadRetryRequested = createEvent();
export const chatSaveRetryRequested = createEvent();
export const chatGmModeChanged = createEvent<boolean>();
export const messageEditRequested = createEvent<number>();
export const messageEditChanged = createEvent<{ id: number; text: string; index?: number }>();
export const messageEditCancelled = createEvent();
export const messageEditSubmitted = createEvent<number>();
export const preparedMessageEditSubmitted = createEvent<{ id: number; transform: import('./extensions').ChatInputSelection }>();
export const messageDeleteRequested = createEvent<number>();
export const messageRegenerateRequested = createEvent<number>();
export const replyVariantRequested = createEvent<ChatReplyVariantSelection>();
export const reasoningToggled = createEvent<{ id: number; afterToolCallId: string | undefined; open: boolean }>();

export const $chatVisible = createStore(false).on(chatShown, () => true).reset(chatHidden, sessionEnded);
const navigateFx = createEffect(({ session, action, id, realm, loadList }: Navigation) =>
  runPersonaSelectionChange(session, async () => {
    const chats = action === 'initial' || loadList || (action === 'create' && realm) ? await chatApi.list(session) : undefined;
    const target = action === 'initial' ? chats?.[0]?.id : id;
    const { personaSelection, ...chat } = target ? await chatApi.enter(session, target) : await chatApi.create(session, realm);
    return { chat, chats, personaSelection };
  }));
const saveChatFx = createEffect((change: Save) => {
  const { session, id, revision } = change;
  if (change.selection) return chatApi.selectVariant(session, id, { revision, ...change.selection });
  if (change.variable) return chatApi.setVariable(session, id, { revision, ...change.variable });
  const { messages, gmMode, activity, replaceId, inputTransform, preparation } = change;
  return chatApi.save(session, id, { revision, messages, gmMode, activity, replaceId, inputTransform }, preparation?.signal);
});
const manageChatFx = createEffect(async ({ session, change }: { session: ActiveSession; current: string; change: ChatManagement }) => {
  if (change.action === 'rename') return { summary: await chatApi.rename(session, change.id, change.title) };
  if (change.action === 'copy') return { copied: await chatApi.copy(session, change.id, change.request) };
  if (change.action === 'export') {
    const chat = await chatApi.open(session, change.id);
    session.signal.throwIfAborted();
    const data = new Blob([JSON.stringify(chat, null, 2)], { type: 'application/json' });
    downloadFile(data, `chat-${chat.id}.json`);
    return {};
  }
  try {
    await chatApi.remove(session, change.id, change.revision);
  } catch (error) {
    // The delete may have succeeded before the connection dropped.
    if (!(error instanceof ApiError) || error.code !== 'chat_not_found') throw error;
  }
  return { deleted: change.id };
});
const chatOpened = inActiveSession(navigateFx.done, ({ session }) => session);
sample({ clock: chatOpened, fn: ({ result }) => result.personaSelection, target: personaSelectionApplied });
const openFailed = inActiveSession(navigateFx.fail, ({ session }) => session);
const saveSucceeded = inActiveSession(saveChatFx.done, ({ session }) => session);
const variantSelected = saveSucceeded.filter({ fn: ({ params }) => params.selection !== undefined });
const saveFailed = inActiveSession(saveChatFx.fail, ({ session }) => session);
const preparedSendStarted = sample({ clock: saveChatFx, filter: ({ preparation, reply }) => Boolean(preparation && reply) });
const preparedInputSaved = saveSucceeded.filter({ fn: ({ params }) => Boolean(params.preparation) });
const preparedSendSaved = preparedInputSaved.filter({ fn: ({ params }) => Boolean(params.reply) });
const preparationFailed = saveFailed.filter({ fn: ({ params }) => Boolean(params.preparation && !params.preparation.signal.aborted) });
const failedInputSave = preparationFailed.filterMap(({ params, error }) =>
  'inputTransform' in params && params.inputTransform && errorCode(error) === 'plugin_settings_conflict' ? params.inputTransform.id : undefined);
const variableRejected = saveFailed.filter({ fn: ({ params, error }) => Boolean(params.variable && errorCode(error) === 'chat_variable_invalid') });
const chatMissing = createEvent<{ id: string; draft?: string }>();
sample({
  clock: saveFailed,
  filter: ({ error }) => errorCode(error) === 'chat_not_found',
  fn: ({ params }) => ({ id: params.id, draft: 'draftToRecover' in params ? params.draftToRecover : undefined }),
  target: chatMissing,
});
const chatManagementSucceeded = inActiveSession(manageChatFx.done, ({ session }) => session);
const managementFailed = inActiveSession(manageChatFx.fail, ({ session }) => session);
export const chatListChanged = chatManagementSucceeded.filterMap(({ result }) =>
  result.summary || result.copied || result.deleted ? result : undefined);
const chatDeleted = chatManagementSucceeded.filterMap(({ result }) => result.deleted);
const activeChatDeleted = chatManagementSucceeded.filter({ fn: ({ params, result }) => Boolean(result.deleted && result.deleted === params.current) });

const notifyChatFx = createEffect(({ id, notice }: { id: string; notice?: Parameters<typeof notify>[0] }) => {
  notifications.hide(id);
  if (notice) notify({ ...notice, id });
});
sample({
  clock: chatManagementSucceeded,
  filter: ({ params }) => params.change.action === 'copy' || params.change.action === 'export',
  fn: ({ params: { change }, result }) => ({ id: `chat-${change.action}-${change.id}`,
    notice: result.copied ? { tone: 'success' as const, message: 'chat.copySucceeded' as const } : undefined }),
  target: notifyChatFx,
});
sample({
  clock: managementFailed,
  filter: ({ params }) => params.change.action === 'copy' || params.change.action === 'export',
  fn: ({ params: { change }, error }) => ({ id: `chat-${change.action}-${change.id}`,
    notice: { tone: 'error' as const, message: `error.${errorCode(error)}` as const,
      title: change.action === 'copy' ? 'chat.copyFailed' as const : 'chat.exportFailed' as const } }),
  target: notifyChatFx,
});

export const $chatManaging = createStore(false).on(manageChatFx, () => true)
  .reset(chatManagementSucceeded, managementFailed, sessionEnded);
export const $chatManagementError = createStore<ErrorCode | null>(null)
  .on(managementFailed, (_, { error }) => errorCode(error))
  .reset(manageChatFx, chatManagementDialogOpened, chatManagementDialogClosed, chatRenameChanged, sessionEnded);

const $saved = createStore<SavedChat | null>(null)
  .on(chatOpened, (_, { result }) => result.chat)
  .on(saveSucceeded, (_, { result }) => result)
  .on(chatManagementSucceeded, (chat, { result: { summary } }) => chat && summary?.id === chat.id
    ? { ...chat, ...summary, revision: chat.revision } : chat)
  .reset(activeChatDeleted, chatMissing, sessionEnded);
export const $chatId = $saved.map((chat) => chat?.id ?? '');
export const $chatRevision = $saved.map((chat) => chat?.revision ?? null);
export const $chatSummary = $saved.map((chat): ChatSummary | null => chat &&
  { id: chat.id, title: chat.title, realmId: chat.realmId, createdAt: chat.createdAt, updatedAt: chat.updatedAt, revision: chat.revision });
export const $chatRealm = $saved.map((chat) => chat?.realm ?? null);
const $chatRealmId = $saved.map((chat) => chat?.realmId ?? null);
export const $chatGmMode = $saved.map((chat) => chat?.gmMode ?? false);
const noVariants: Record<number, ChatReplyVariants> = {};
export const $chatReplyVariants = $saved.map((chat) => chat?.replyVariants ?? noVariants);
export const $chats = createStore<ChatSummary[]>([])
  .on(chatOpened, (chats, { result }) => updateChatList(result.chats ?? chats, result.chat))
  .on(saveSucceeded, (chats, { result }) => updateChatList(chats, result))
  .on(chatManagementSucceeded, (chats, { result: { summary, copied } }) => {
    const chat = summary ?? copied;
    const previous = summary && chats.find(({ id }) => id === summary.id);
    return chat ? updateChatList(chats, previous ? { ...chat, revision: previous.revision } : chat) : chats;
  })
  .on(chatDeleted, (chats, id) => chats.filter((chat) => chat.id !== id))
  .on(chatMissing, (chats, { id }) => chats.filter((chat) => chat.id !== id))
  .on(openFailed, (chats, { params, error }) => errorCode(error) === 'chat_not_found'
    ? chats.filter(({ id }) => id !== params.id) : chats)
  .reset(sessionEnded);

export const $savedChatList = combine($chats, $chatId, $chatRealmId, (chats, currentId, currentRealmId) =>
  currentId ? chats.filter(({ realmId }) => (realmId ?? null) === currentRealmId) : chats);
export const $unlinkedChat = combine($chats, $chatRealmId, (chats, realmId) =>
  realmId ? chats.find((chat) => !chat.realmId) ?? null : null);

function updateChatList(chats: ChatSummary[], { id, title, createdAt, updatedAt, revision, realmId }: ChatSummary) {
  return [{ id, title, createdAt, updatedAt, revision, ...(realmId && { realmId }) }, ...chats.filter((chat) => chat.id !== id)]
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

const $loadError = createStore<{ code: ErrorCode; params: Navigation } | null>(null)
  .on(openFailed, (_, { params, error }) => ({ params, code: errorCode(error) }))
  .reset(navigateFx, activeChatDeleted, sessionEnded);
const $saveError = createStore<{ code: ErrorCode; params: Save } | null>(null)
  .on(saveFailed, (_, { params, error }) => {
    const code = errorCode(error);
    if (params.preparation && (params.preparation.signal.aborted || code !== 'chat_conflict')) return null;
    return params.variable && code === 'chat_variable_invalid' ? null : { params, code };
  })
  .reset(chatMissing)
  .reset(saveChatFx, chatOpened, sessionEnded);

sample({ clock: [openFailed, saveFailed, managementFailed], fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });

export const $chatLoadError = $loadError.map((failure) => failure?.code ?? null);
export const $chatMissing = createStore(false).on(chatMissing, () => true).reset(chatOpened, sessionEnded);
export const $chatSaveError = $saveError.map((failure) => failure?.code ?? null);
export const $chatLoading = createStore(false).on(navigateFx, () => true).reset(chatOpened, openFailed, sessionEnded);
const $saving = createStore(false).on(saveChatFx, () => true).reset(saveSucceeded, saveFailed, sessionEnded);
const $preparation = createStore<{ controller: AbortController; editing: boolean } | null>(null)
  .on(saveChatFx, (_, { preparation, reply }) => preparation ? { controller: preparation, editing: !reply } : null)
  .reset(saveSucceeded, saveFailed, sessionEnded);
export const $chatPreparingInput = $preparation.map(Boolean);
sample({ clock: [chatStopRequested, chatHidden], source: $preparation, filter: (work) => work !== null,
  fn: (work) => work!.controller, target: abortFx });
sample({ clock: messageEditCancelled, source: $preparation, filter: (work) => work?.editing === true,
  fn: (work) => work!.controller, target: abortFx });

const $navigation = combine({ session: $activeSession, busy: $chatLoading, current: $chatId });
sample({
  clock: chatShown,
  source: { navigation: $navigation, missing: $chatMissing, failure: $loadError },
  filter: ({ navigation: { session, busy, current }, missing, failure }) => session !== null && !busy && !current && !missing && !failure,
  fn: ({ navigation: { session } }): Navigation => ({ session: session!, action: 'initial' }),
  target: navigateFx,
});
sample({
  clock: chatLoadRetryRequested,
  source: $loadError,
  filter: (failure) => failure !== null,
  fn: (failure) => failure!.params,
  target: navigateFx,
});
sample({
  clock: chatSaveRetryRequested,
  source: $saveError,
  filter: (failure) => failure !== null && failure.code !== 'chat_conflict',
  fn: (failure) => failure!.params,
  target: saveChatFx,
});
sample({
  clock: chatSaveRetryRequested,
  source: $saveError,
  filter: (failure) => failure?.code === 'chat_conflict',
  fn: (failure): Navigation => ({ session: failure!.params.session, action: 'open', id: failure!.params.id, keepDraft: Boolean(failure!.params.preparation) }),
  target: navigateFx,
});

const $messages = createStore<Message[]>([]).reset(sessionEnded);
const $activity = createStore<ChatActivityTurn[]>([])
  .on(chatOpened, (_, { result }) => result.chat.activity ?? [])
  .on(variantSelected, (_, { result }) => result.activity ?? [])
  .reset(sessionEnded);
const $reply = createStore<Reply | null>(null).reset(sessionEnded);
const $replaceId = $reply.map((reply) => reply?.replaceId ?? null);
export const $chatMessages = combine($messages, $replaceId, (messages, replaceId) =>
  replaceId !== null ? messages.slice(0, -1) : messages);
const $nextId = createStore(1)
  .on(chatOpened, (_, { result }) => (result.chat.messages.at(-1)?.id ?? 0) + 1)
  .reset(sessionEnded);
$messages
  .on(chatOpened, (_, { result }) => result.chat.messages)
  .on(saveSucceeded, (_, { result }) => result.messages);

export const $chatLocked = combine($chatLoading, $saving, $saveError, $reply, $chatManaging,
  (loading, saving, failure, reply, managing) => loading || saving || failure !== null || reply !== null || managing);

type VariableQuery = { id: string; session: ActiveSession };
type VariablePanel = { query: VariableQuery; data?: ChatVariable[]; loading: boolean; error?: ErrorCode };
type VariableEdit = { variable: ChatVariable; text: string; invalid?: true };
export const chatVariablesOpened = createEvent();
export const chatVariablesClosed = createEvent();
export const chatVariableChangeRequested = createEvent<ChatVariableChange>();
export const chatVariableEditStarted = createEvent<ChatVariable>();
export const chatVariableEditCancelled = createEvent();
export const chatVariableTextChanged = createEvent<string>();
export const chatVariableEditSubmitted = createEvent();

const loadVariablesFx = createEffect(({ id, session }: VariableQuery) => chatApi.variables(session, id));
const variablesLoaded = inActiveSession(loadVariablesFx.done, ({ session }) => session);
const variablesFailed = inActiveSession(loadVariablesFx.fail, ({ session }) => session);
const variableSaved = saveSucceeded.filter({ fn: ({ params }) => params.variable !== undefined });
export const $chatVariables = createStore<VariablePanel | null>(null)
  .on(loadVariablesFx, (panel, query) => ({ query, loading: true, data: panel?.query.id === query.id ? panel.data : undefined }))
  .on(variablesLoaded, (panel, { params, result }) => panel?.query === params ? { query: params, loading: false, data: result } : panel)
  .on(variablesFailed, (panel, { params, error }) => panel?.query === params ? { ...panel, loading: false, error: errorCode(error) } : panel)
  .on(variableRejected, (panel) => panel && { ...panel, error: 'chat_variable_invalid' })
  .reset(chatVariablesClosed, chatOpened, chatHidden, activeChatDeleted, chatMissing, sessionEnded);
export const $chatVariableEdit = createStore<VariableEdit | null>(null)
  .on(chatVariableEditStarted, (_, variable) => ({ variable, text: variableFormat(variable.definition) === 'json' ? JSON.stringify(variable.value, null, 2) : String(variable.value) }))
  .on(chatVariableTextChanged, (edit, text) => edit && { ...edit, text, invalid: undefined })
  .reset(chatVariableEditCancelled, chatVariablesClosed, chatOpened, chatHidden, activeChatDeleted, chatMissing, sessionEnded, variableSaved);

sample({
  clock: chatVariablesOpened, source: { session: $activeSession, id: $chatId },
  filter: ({ session, id }) => session !== null && !!id,
  fn: ({ session, id }) => ({ session: session!, id }), target: loadVariablesFx,
});
sample({
  clock: variableSaved, source: $chatVariables,
  filter: (panel, { result }) => panel?.query.id === result.id,
  fn: (panel) => ({ ...panel!.query }), target: loadVariablesFx,
});
sample({ clock: variablesFailed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });

const variableEditValidated = sample({
  clock: chatVariableEditSubmitted, source: $chatVariableEdit,
  filter: (edit) => edit !== null,
  fn: (edit) => {
    const { variable: { owner, definition }, text } = edit!;
    try {
      const value: unknown = variableFormat(definition) === 'json' ? JSON.parse(text) : text;
      if (isVariableValue(value)) return { name: definition.name, owner, value } satisfies ChatVariableChange;
    } catch { /* The form shows the shared value validation error. */ }
    return null;
  },
});
$chatVariableEdit.on(variableEditValidated, (edit, change) => edit && !change ? { ...edit, invalid: true } : edit);
sample({ clock: variableEditValidated.filterMap((change) => change ?? undefined), target: chatVariableChangeRequested });
sample({
  clock: chatVariableChangeRequested,
  source: { session: $activeSession, chat: $saved, panel: $chatVariables, locked: $chatLocked },
  filter: ({ session, chat, panel, locked }, { name, owner, value }) => {
    const variable = panel?.data?.find(({ definition, owner: key }) => definition.name === name && key === owner);
    return session !== null && !!chat && panel?.query.id === chat.id && !panel.loading && !locked && !!variable &&
      (value === undefined ? Boolean(variable.overridden) : !variable.fixed && !variable.conflict && acceptsVariableValue(variable.definition, value));
  },
  fn: ({ session, chat }, variable): Save => ({ session: session!, id: chat!.id, revision: chat!.revision, variable }),
  target: saveChatFx,
});

sample({
  clock: replyVariantRequested,
  source: { session: $activeSession, chat: $saved, visible: $chatVisible, locked: $chatLocked },
  filter: ({ session, chat, visible, locked }, { replyId, index }) => {
    const variant = chat?.replyVariants?.[replyId];
    return visible && !locked && session !== null && variant !== undefined &&
      Number.isSafeInteger(index) && index >= 0 && index < variant.total && index !== variant.index;
  },
  fn: ({ session, chat }, selection): Save => ({ session: session!, id: chat!.id, revision: chat!.revision, selection }),
  target: saveChatFx,
});

$messages.reset(activeChatDeleted, chatMissing);
$activity.reset(activeChatDeleted, chatMissing);
sample({
  clock: activeChatDeleted,
  source: { session: $activeSession, visible: $chatVisible },
  filter: ({ session, visible }) => session !== null && visible,
  fn: ({ session }): Navigation => ({ session: session!, action: 'initial' }),
  target: navigateFx,
});

const $chatNavigation = combine($navigation, $chatLocked, (navigation, locked) => ({ ...navigation, locked }));
const initialManager = { dialog: undefined, draft: '', invalid: false };
export const $chatManager = createStore<{ dialog?: ManagementDialog; draft: string; invalid: boolean }>(initialManager)
  .on(chatManagementDialogOpened, (_, dialog) => ({ dialog, draft: dialog.kind === 'rename' ? dialog.chat.title : '', invalid: false }))
  .on(chatRenameChanged, (state, draft) => state.dialog?.kind === 'rename' ? { ...state, draft, invalid: false } : state)
  .on(chatManagementSucceeded, (state, { params: { change } }) => {
    const { dialog } = state;
    if (!dialog || dialog.kind === 'list' || dialog.kind !== change.action || dialog.chat.id !== change.id) return state;
    return dialog.fromList ? { ...initialManager, dialog: { kind: 'list' } } : initialManager;
  })
  .reset(chatManagementDialogClosed, sessionEnded);

const rename = sample({
  clock: chatRenameSubmitted,
  source: { manager: $chatManager, locked: $chatLocked },
  filter: ({ manager, locked }) => !locked && manager.dialog?.kind === 'rename',
  fn: ({ manager }) => {
    const title = manager.draft.trim();
    return { id: (manager.dialog as { chat: ChatSummary }).chat.id, title, valid: Boolean(readChatTitle(title)) };
  },
});
$chatManager.on(rename, (state, { valid }) => ({ ...state, invalid: !valid }));
sample({
  clock: chatHidden,
  source: $chatManager,
  filter: ({ dialog }) => Boolean(dialog && (dialog.kind === 'list' || dialog.surface !== 'history')),
  fn: () => undefined,
  target: chatManagementDialogClosed,
});
sample({
  clock: rename,
  filter: ({ valid }) => valid,
  fn: ({ id, title }): ChatManagement => ({ id, title, action: 'rename' }),
  target: chatManagementRequested,
});
sample({
  clock: chatDeleteConfirmed,
  source: $chatManager,
  filter: ({ dialog }) => dialog?.kind === 'delete',
  fn: ({ dialog }): ChatManagement => ({ id: (dialog as { chat: ChatSummary }).chat.id, revision: (dialog as { chat: ChatSummary }).chat.revision, action: 'delete' }),
  target: chatManagementRequested,
});

sample({
  clock: chatManagementRequested,
  source: $chatNavigation,
  filter: ({ session, locked }) => session !== null && !locked,
  fn: ({ session, current }, change) => ({ session: session!, current, change }),
  target: manageChatFx,
});

const $copyRetries = createStore<ReadonlyMap<string, ChatCopyRequest>>(new Map())
  .on(managementFailed, (retries, { params: { change }, error }) => {
    if (change.action !== 'copy') return retries;
    const code = errorCode(error);
    const next = new Map(retries);
    if (code === 'chat_not_found' || code === 'chat_conflict' || code === 'chat_title_invalid') next.delete(change.id);
    else next.set(change.id, change.request);
    return next;
  })
  .on(chatManagementSucceeded, (retries, { params: { change } }) => {
    if (change.action !== 'copy' || !retries.has(change.id)) return retries;
    const next = new Map(retries);
    next.delete(change.id);
    return next;
  })
  .reset(sessionEnded);
sample({
  clock: chatCopyRequested,
  source: { retries: $copyRetries, language: $i18n },
  fn: ({ retries, language: { t } }, { id, title }): ChatManagement => {
    const name = Array.from(t('chat.copyTitle', { name: title || t('chat.untitled') })).slice(0, chatTitleLimit).join('').trimEnd();
    return { id, action: 'copy', request: retries.get(id) ?? { id: newLocalId(), title: name } };
  },
  target: chatManagementRequested,
});
sample({ clock: chatExportRequested, fn: (id): ChatManagement => ({ id, action: 'export' }), target: chatManagementRequested });
sample({
  clock: [chatCreateRequested.map(() => undefined), realmChatCreateRequested],
  source: { navigation: $chatNavigation, chat: $saved },
  filter: ({ navigation: { session, locked } }) => session !== null && !locked,
  fn: ({ navigation: { session, current }, chat }, requestedRealmId): Navigation => {
    const realmId = requestedRealmId ?? chat?.realmId;
    return {
      session: session!, action: 'create', keepDraft: !current && requestedRealmId === undefined,
      realm: realmId ? { realmId, id: newLocalId() } : undefined,
    };
  },
  target: navigateFx,
});
const chatEntryRequested = [
  chatOpenRequested.map((id): ChatEntry => ({ id, tab: 'chat' })),
  chatLogOpenRequested.map((id): ChatEntry => ({ id, tab: 'log' })),
];
const currentEntryRequested = sample({
  clock: chatEntryRequested,
  source: $chatId,
  filter: (id, entry) => id === entry.id,
  fn: (_, entry) => entry,
});
export const $chatEntry = createStore<ChatEntry | null>(null)
  .on(currentEntryRequested, (_, entry) => entry)
  .on(chatOpened, (entry, { params, result }): ChatEntry =>
    entry?.id === result.chat.id && !params.tab ? entry : { id: result.chat.id, tab: params.tab ?? 'chat' })
  .reset(activeChatDeleted, chatMissing, sessionEnded);
sample({
  clock: chatEntryRequested,
  source: { navigation: $chatNavigation, visible: $chatVisible },
  filter: ({ navigation: { session, locked, current }, visible }, { id, tab }) =>
    session !== null && !locked && (id !== current || (!visible && tab === 'chat')),
  fn: ({ navigation: { session, current } }, { id, tab }): Navigation =>
    ({ session: session!, action: 'open', id, tab, keepDraft: !current || id === current, loadList: !current }),
  target: navigateFx,
});

type DraftPreview = { id: string; transformRevision?: number; chatId: string; revision: number; draft: string; session: ActiveSession; controller: AbortController };
const previewDraftFx = createEffect(({ session, chatId, id, transformRevision, revision, draft, controller }: DraftPreview) =>
  chatApi.previewInput(session, chatId, { id, revision, text: draft.trim(), transformRevision }, controller.signal));
const previewReady = inActiveSession(previewDraftFx.done, ({ session }) => session);
const previewFailed = inActiveSession(previewDraftFx.fail, ({ session }) => session);
const $draftPreview = createStore<DraftPreview | null>(null).on(previewDraftFx, (_, request) => request)
  .reset(previewReady, previewFailed, sessionEnded);
export const $chatPreparingDraft = $draftPreview.map(Boolean);
sample({ clock: [chatStopRequested, chatHidden, navigateFx], source: $draftPreview,
  filter: (request) => request !== null, fn: (request) => request!.controller, target: abortFx });
const visiblePreviewFailed = previewFailed.filter({ fn: ({ params }) => !params.controller.signal.aborted });
export const chatInputConfigurationOutdated = merge([failedInputSave, visiblePreviewFailed.filterMap(({ params, error }) =>
  errorCode(error) === 'plugin_settings_conflict' ? params.id : undefined)]);
export const $chatDraftPreviewError = createStore<ErrorCode | null>(null)
  .on(visiblePreviewFailed, (_, { error }) => errorCode(error)).reset(previewDraftFx, chatDraftChanged, chatDraftRestored, chatOpened, chatSendRequested, sessionEnded);
sample({ clock: visiblePreviewFailed, fn: ({ params: { session }, error }) => ({ session, error }), target: protectedRequestFailed });

type DraftTranslation = { id: string; transformRevision?: number; original: string };
type ComposerDraft = { text: string; translation: DraftTranslation | null };
type ComposerDrafts = ReadonlyMap<string, ComposerDraft>;
const emptyDraft: ComposerDraft = { text: '', translation: null };
// The empty chat ID holds text entered before the first chat loads or recovered from a missing chat.
function setComposerDraft(drafts: ComposerDrafts, chatId: string, draft: ComposerDraft): ComposerDrafts {
  const next = new Map(drafts);
  if (draft.text) next.set(chatId, draft);
  else next.delete(chatId);
  return next;
}

const $composerDrafts = createStore<ComposerDrafts>(new Map())
  .on(chatOpened, (drafts, { params, result }) => {
    const pending = drafts.get('');
    if (!pending || (params.action !== 'initial' && !params.keepDraft)) return drafts;
    const { id } = result.chat;
    const existing = drafts.get(id);
    const draft = existing ? { text: [existing.translation?.original ?? existing.text, pending.text].join('\n\n'), translation: null } : pending;
    return setComposerDraft(setComposerDraft(drafts, '', emptyDraft), id, draft);
  })
  .on(chatMissing, (drafts, { id, draft }) => {
    const text = drafts.get(id)?.text;
    return setComposerDraft(setComposerDraft(drafts, id, emptyDraft), '', {
      text: [...new Set([draft, text].filter(Boolean))].join('\n\n'), translation: null,
    });
  })
  .on(chatDeleted, (drafts, id) => drafts.has(id) ? setComposerDraft(drafts, id, emptyDraft) : drafts)
  .on(preparedSendSaved, (drafts, { params }) => {
    const stored = drafts.get(params.id);
    return stored && 'draftToRecover' in params && params.draftToRecover === stored.text
      ? setComposerDraft(drafts, params.id, emptyDraft) : drafts;
  })
  .reset(sessionEnded);
const $currentDraft = combine($composerDrafts, $chatId, (drafts, id) => drafts.get(id) ?? emptyDraft);
export const $chatDraft = $currentDraft.map(({ text }) => text);
export const $chatDraftTranslation = $currentDraft.map(({ translation }) => translation);
export const $chatDraftsDirty = $composerDrafts.map((drafts) => [...drafts.values()].some(({ text }) => Boolean(text.trim())));

const composerDraftChanged = sample({
  clock: chatDraftChanged, source: { id: $chatId, draft: $currentDraft },
  fn: ({ id, draft }, text) => ({ id, draft: { text, translation: text.trim() ? draft.translation : null } }),
});
$composerDrafts.on(composerDraftChanged, (drafts, { id, draft }) => setComposerDraft(drafts, id, draft));

const previewApplied = sample({ clock: previewReady, source: { chatId: $chatId, revision: $chatRevision, draft: $chatDraft },
  filter: ({ chatId, revision, draft }, { params }) => !params.controller.signal.aborted &&
    params.chatId === chatId && params.revision === revision && params.draft === draft,
  fn: (_, { params, result }) => ({ id: params.id, transformRevision: result.transformRevision ?? params.transformRevision,
    chatId: params.chatId, original: params.draft, text: result.text }),
});
const originalRestored = sample({
  clock: chatDraftRestored, source: { id: $chatId, translation: $chatDraftTranslation },
  filter: ({ translation }) => translation !== null,
  fn: ({ id, translation }) => ({ id, draft: { text: translation!.original, translation: null } }),
});
$composerDrafts
  .on(previewApplied, (drafts, { chatId, text, ...translation }) => setComposerDraft(drafts, chatId, { text, translation }))
  .on(originalRestored, (drafts, { id, draft }) => setComposerDraft(drafts, id, draft));

const $composer = combine({
  session: $activeSession, visible: $chatVisible, draft: $chatDraft, locked: $chatLocked, chatId: $chatId, nextId: $nextId,
  enabledTools: $enabledTools, toolSettingsReady: $toolSettingsReady, previewing: $chatPreparingDraft,
});
export const $chatPreparationError = createStore<ErrorCode | null>(null)
  .on(preparationFailed.filter({ fn: ({ params, error }) => Boolean(params.reply) && errorCode(error) !== 'chat_conflict' }), (_, { error }) => errorCode(error))
  .reset(chatDraftChanged, chatDraftRestored, saveChatFx, chatOpened, chatMissing, sessionEnded);
function canUseComposer({ session, visible, locked, chatId, previewing }: StoreValue<typeof $composer>) {
  return session !== null && visible && !locked && !previewing && Boolean(chatId);
}

function canGenerate(composer: StoreValue<typeof $composer>) {
  return composer.toolSettingsReady && canUseComposer(composer);
}

function canTranslateDraft(composer: StoreValue<typeof $composer>) {
  return canUseComposer(composer) && Boolean(composer.draft.trim());
}

function canSend(composer: StoreValue<typeof $composer>) {
  return composer.toolSettingsReady && canTranslateDraft(composer);
}

sample({ clock: chatDraftTranslationRequested, source: { composer: $composer, revision: $chatRevision, translation: $chatDraftTranslation },
  filter: ({ composer, revision, translation }) => revision !== null && !translation && canTranslateDraft(composer),
  fn: ({ composer: { session, chatId, draft }, revision }, input): DraftPreview =>
    ({ ...(typeof input === 'string' ? { id: input } : input), session: session!, chatId, revision: revision!, draft, controller: new AbortController() }), target: previewDraftFx });

function createReply(session: ActiveSession, enabledTools: readonly ToolId[], id: number, time: number, replaceId?: number): Reply {
  return {
    generation: { session, controller: new AbortController(), enabledTools },
    message: { id, role: 'assistant', text: '', time },
    activity: [],
    replaceId,
  };
}

export const $chatCanSend = $composer.map(canSend);
export const $chatCanTranslateDraft = $composer.map(canTranslateDraft);
export const chatTokenViewChanged = createEvent<'chat' | 'log' | 'hidden'>();
const $tokenView = createStore<'chat' | 'log' | 'hidden'>('hidden').on(chatTokenViewChanged, (_, view) => view).reset(chatHidden, sessionEnded);

export const chatDraftAppendRequested = createEvent<{ session: ActiveSession; chatId: string; text: string }>();
export const $chatCanAppendToDraft = combine($composer, $tokenView, $chatDraftTranslation, $chatPreparingInput,
  (composer, view, translation, preparing) => view === 'chat' && !translation && !preparing && canUseComposer(composer));
sample({ clock: chatDraftAppendRequested, source: { composer: $composer, allowed: $chatCanAppendToDraft },
  filter: ({ composer, allowed }, { session, chatId, text }) => allowed && composer.session === session && composer.chatId === chatId &&
    typeof text === 'string' && text.trim().length > 0 && text.isWellFormed(),
  fn: ({ composer: { draft } }, { text }) => {
    const separator = draft && !draft.endsWith('\n') && !text.startsWith('\n') ? '\n' : '';
    return draft + separator + text;
  }, target: chatDraftChanged,
});

type TokenCountRequest = { session: ActiveSession; id: string; revision: number; draft: string; controller: AbortController };
type TokenCountState = { request: TokenCountRequest } & (
  { status: 'loading' } | { status: 'ready'; count: ChatTokenCount } | { status: 'error' }
);

const countTokensFx = createEffect(async ({ session, id, revision, draft, controller }: TokenCountRequest) => {
  const { signal } = controller;
  signal.throwIfAborted();
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, 650);
    function cancel() {
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', cancel, { once: true });
  });
  signal.throwIfAborted();
  return chatApi.countTokens(session, id, { revision, draft }, signal);
});
export const $chatTokenCount = createStore<TokenCountState | null>(null)
  .on(inActiveSession(countTokensFx.done, ({ session }) => session), (state, { params, result }) =>
    state?.request === params ? { request: params, status: 'ready', count: result } : state);
const tokenCountFailed = sample({
  clock: inActiveSession(countTokensFx.fail, ({ session }) => session), source: $chatTokenCount,
  filter: (state, { params }) => state?.request === params,
  fn: (_, failure) => failure,
});
$chatTokenCount.on(tokenCountFailed, (_, { params }) => ({ request: params, status: 'error' }));
sample({ clock: tokenCountFailed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });

const $tokenCountInput = combine($composer, $chatRevision, $tokenView, $selectedPersona, (composer, revision, view) => {
  if (view !== 'chat' || revision === null || !canGenerate(composer)) return null;
  return { session: composer.session!, id: composer.chatId, revision, draft: composer.draft };
});
const tokenCountRefreshed = sample({
  clock: chatInstructionBindingSaved, source: $tokenCountInput,
  filter: (input, chatId) => input?.id === chatId,
});
const tokenPreviewChanged = sample({
  clock: [$tokenCountInput.updates, tokenCountRefreshed],
  source: $chatTokenCount,
  fn: (previous, input) => ({ previous, request: input && { ...input, controller: new AbortController() } }),
});
$chatTokenCount.on(tokenPreviewChanged, (_, { request }) => request && { request, status: 'loading' });
sample({
  clock: tokenPreviewChanged.filterMap(({ previous }) => previous?.status === 'loading' ? previous.request.controller : undefined),
  target: abortFx,
});
sample({
  clock: tokenPreviewChanged.filterMap(({ request }) => request ?? undefined),
  target: countTokensFx,
});

type ArchivedTokenRequest = { session: ActiveSession; id: string; revision: number; controller: AbortController };
const loadArchivedTokensFx = createEffect(({ session, id, revision, controller }: ArchivedTokenRequest) =>
  chatApi.archivedTokenCounts(session, id, revision, controller.signal));
const $archivedTokens = createStore<{ request: ArchivedTokenRequest; counts?: ChatLogTokenBreakdowns } | null>(null);
export const $chatOpeningTokens = $archivedTokens.map((state) => state?.counts?.openingTokens ?? null);
const $archivedTokenInput = combine($activeSession, $chatId, $chatRevision, $tokenView, (session, id, revision, view) =>
  session && id && revision !== null && view === 'log' ? { session, id, revision } : null);
const archivedTokenViewChanged = sample({
  clock: $archivedTokenInput.updates, source: $archivedTokens,
  fn: (previous, input) => ({ previous, request: input && { ...input, controller: new AbortController() } }),
});
$archivedTokens
  .on(archivedTokenViewChanged, (_, { request }) => request && { request })
  .on(inActiveSession(loadArchivedTokensFx.done, ({ session }) => session), (state, { params, result }) =>
    state?.request === params ? { request: params, counts: result } : state);
sample({
  clock: archivedTokenViewChanged.filterMap(({ previous }) => previous?.request.controller),
  target: abortFx,
});
sample({ clock: archivedTokenViewChanged.filterMap(({ request }) => request ?? undefined), target: loadArchivedTokensFx });
sample({
  clock: inActiveSession(loadArchivedTokensFx.fail, ({ session }) => session), source: $archivedTokens,
  filter: (state, { params }) => state?.request === params,
  fn: (_, { params, error }) => ({ session: params.session, error }),
  target: protectedRequestFailed,
});

export const messageSent = sample({
  clock: chatSendRequested,
  source: { composer: $composer, persona: $selectedPersona, translation: $chatDraftTranslation },
  filter: ({ composer, translation }) => !translation && canSend(composer),
  fn: ({ composer: { session, chatId, nextId, draft, enabledTools }, persona }) => {
    const time = Date.now();
    const user: Message = { id: nextId, role: 'user', text: draft.trim(), time,
      ...(persona && { author: { personaId: persona.id, name: persona.name } }) };
    const reply = createReply(session!, enabledTools, nextId + 1, time);
    return { user, reply, chatId, draftToRecover: draft };
  },
});
export const preparedMessageSent = preparedSendSaved.map(() => undefined);
$messages.on(messageSent, (messages, { user }) => [...messages, user]);
$nextId.on(messageSent, (_, { reply }) => reply.message.id + 1);
$nextId.on(preparedSendSaved, (next, { params }) => Math.max(next, params.reply!.message.id + 1));
$composerDrafts.on(messageSent, (drafts, { chatId }) => setComposerDraft(drafts, chatId, emptyDraft));

sample({ clock: chatSendRequested, source: $chatDraftTranslation, filter: (translation) => translation !== null,
  fn: (translation) => ({ id: translation!.id, transformRevision: translation!.transformRevision }), target: chatPreparedSendRequested });

sample({
  clock: chatPreparedSendRequested,
  source: { composer: $composer, chat: $saved, messages: $messages, translation: $chatDraftTranslation },
  filter: ({ composer, chat }) => chat !== null && canSend(composer),
  fn: ({ composer: { session, draft, nextId, enabledTools }, chat, messages, translation }, input): Save => {
    const { id, transformRevision } = typeof input === 'string' ? { id: input, transformRevision: undefined } : input;
    const time = Date.now();
    const reply = createReply(session!, enabledTools, nextId + 1, time);
    const prepared = translation?.id === id ? translation : null;
    return { session: session!, id: chat!.id, revision: chat!.revision,
      messages: [...messages, { id: nextId, role: 'user', text: (prepared?.original ?? draft).trim(), time }],
      reply, draftToRecover: draft, inputTransform: { id, transformRevision, messageId: nextId, ...(prepared && { preparedText: draft.trim() }) },
      preparation: reply.generation.controller };
  },
  target: saveChatFx,
});

const $regeneration = combine($saved, $composer, (chat, composer) => {
  if (!chat || !canGenerate(composer)) return null;
  const last = chat.messages.at(-1);
  const replaceId = last?.role === 'assistant' ? last.id : undefined;
  const prompt = chatReplyPrompt(chat.messages, replaceId);
  return last && prompt ? { chat, id: last.id, promptId: prompt.id, replaceId } : null;
});
export const $chatRegenerateId = $regeneration.map((target) => target?.id ?? null);
const replyRegenerated = sample({
  clock: messageRegenerateRequested,
  source: { target: $regeneration, composer: $composer },
  filter: ({ target }, id) => target?.id === id,
  fn: ({ target, composer }) => ({
    chat: target!.chat,
    reply: createReply(composer.session!, composer.enabledTools, target!.promptId + 1, Date.now(), target!.replaceId),
  }),
});
$nextId.on(replyRegenerated, (nextId, { reply }) => Math.max(nextId, reply.message.id + 1));

const replyDelta = createEvent<ChatReplyDelta & { generation: Generation }>();
const replyContentReceived = createEvent<{ generation: Generation; text: string; toolCalls: ChatToolCall[]; reasoningBlocks: ChatReasoningBlock[] }>();
const replySubagentActivity = createEvent<{ generation: Generation; active: readonly ActiveSubagent[] }>();
const replyActivityReceived = createEvent<{ generation: Generation; entry: ChatActivityEntry }>();
const generateReplyFx = createEffect(async ({ reply: { generation, replaceId }, chat }: { reply: Reply; chat: SavedChat }) => {
  if (chat.gmMode) return chatApi.gmReply(generation.session, chat, generation.controller.signal, replaceId);
  const publish = scopeBind(replyDelta, { safe: true });
  const report = scopeBind(replyContentReceived, { safe: true });
  const reportSubagent = scopeBind(replySubagentActivity, { safe: true });
  const log = scopeBind(replyActivityReceived, { safe: true });
  const onActivity = (entry: ChatActivityEntry) => log({ generation, entry });
  const start = createChatActivity(onActivity);
  const reply = start('reply', {});
  const { signal } = generation.controller;
  try {
    const result = await streamChatReply(generation.session, chat, generation.enabledTools, signal,
      (delta) => publish({ generation, ...delta }), (text, toolCalls, reasoningBlocks) => report({ generation, text, toolCalls, reasoningBlocks }),
      (active) => reportSubagent({ generation, active }), start, onActivity, replaceId !== undefined || chat.replyVariants !== undefined, replaceId);
    reply.finish('completed', {});
    return result;
  } catch (error) {
    reply.finish(signal.aborted ? 'stopped' : 'failed', { error: errorCode(error) });
    throw error;
  }
});

const replyActivityUpdated = sample({
  clock: replyActivityReceived,
  source: $reply,
  filter: (reply, { generation }) => reply?.generation === generation,
  fn: (reply, { entry }): Reply => {
    const activity = [...reply!.activity];
    const index = activity.findIndex(({ id }) => id === entry.id);
    if (index < 0) activity.push(entry);
    else activity[index] = entry;
    return { ...reply!, activity };
  },
});
$reply.on(replyActivityUpdated, (_, reply) => reply);

function finishActivity(reply: Reply, status: 'completed' | 'failed' | 'stopped'): ChatActivityTurn | undefined {
  if (!reply.activity.length) return;
  const now = Date.now();
  return {
    promptId: reply.message.id - 1,
    entries: reply.activity.map((entry) => entry.status === 'running'
      ? { ...entry, status, duration: Math.max(0, now - entry.time) }
      : entry),
  };
}

const replyContentUpdated = sample({
  clock: replyContentReceived,
  source: $reply,
  filter: (reply, { generation }) => reply?.generation === generation,
  fn: (reply, { text, toolCalls, reasoningBlocks }): Reply => {
    const message = { ...reply!.message, text };
    if (reasoningBlocks.length) message.reasoningBlocks = reasoningBlocks;
    else delete message.reasoningBlocks;
    if (toolCalls.length) message.toolCalls = toolCalls;
    else delete message.toolCalls;
    return { ...reply!, reasoningActive: false, message };
  },
});
$reply.on(replyContentUpdated, (_, reply) => reply);

const replySubagentUpdated = sample({
  clock: replySubagentActivity,
  source: $reply,
  filter: (reply, { generation }) => reply?.generation === generation,
  fn: (reply, { active }): Reply => ({ ...reply!, activeSubagents: active }),
});
$reply.on(replySubagentUpdated, (_, reply) => reply);

const replyPrepared = saveSucceeded.filterMap(({ params, result }) => params.reply && !params.reply.generation.controller.signal.aborted
  ? { reply: params.reply, chat: result } : undefined);
sample({
  clock: replyPrepared,
  filter: $chatVisible,
  target: generateReplyFx,
});
sample({ clock: replyRegenerated, target: generateReplyFx });
$reply.on(generateReplyFx, (_, { reply }) => reply);

const replyUpdated = sample({
  clock: replyDelta,
  source: $reply,
  filter: (reply, { generation, text }) => reply?.generation === generation && Boolean(text),
  fn: (reply, delta): Reply => {
    const message = reply!.message;
    if (delta.type === 'text_delta') return { ...reply!, reasoningActive: false, message: { ...message, text: message.text + delta.text } };
    const { afterToolCallId, text, textOffset } = delta;
    const reasoningBlocks = [...(message.reasoningBlocks ?? [])];
    const last = reasoningBlocks.at(-1);
    if (last && last.afterToolCallId === afterToolCallId) {
      reasoningBlocks[reasoningBlocks.length - 1] = { ...last, text: last.text + text };
    } else {
      reasoningBlocks.push({ text, textOffset, ...(afterToolCallId && { afterToolCallId }) });
    }
    return { ...reply!, reasoningActive: true, message: { ...message, reasoningBlocks } };
  },
});
$reply.on(replyUpdated, (_, reply) => reply);

const replyCompleted = sample({
  clock: inActiveSession(generateReplyFx.done, ({ reply }) => reply.generation.session),
  source: $reply,
  filter: (reply, { params }) => reply?.generation === params.reply.generation,
  fn: (reply, { result }) => {
    const { replaceId, message } = reply!;
    return 'text' in result
      ? { replaceId, message: { ...message, ...result }, activity: finishActivity(reply!, 'completed'), saved: null }
      : { replaceId, message: result.messages.at(-1)!, activity: undefined, saved: result };
  },
});
const replyFailed = sample({
  clock: inActiveSession(generateReplyFx.fail, ({ reply }) => reply.generation.session),
  source: $reply,
  filter: (reply, { params }) => reply?.generation === params.reply.generation,
  fn: (reply, { error, params }) => ({
    replaceId: reply!.replaceId, message: reply!.message, error,
    session: params.reply.generation.session, activity: finishActivity(reply!, 'failed'),
  }),
});
sample({
  clock: replyFailed,
  source: { id: $chatId, messages: $messages },
  filter: ({ id }, { error }) => Boolean(id) && errorCode(error) === 'chat_not_found',
  fn: ({ id, messages }, { message }) => ({ id, draft: messages.find(({ id }) => id === message.id - 1)?.text }),
  target: chatMissing,
});
sample({ clock: replyFailed, fn: ({ session, error }) => ({ session, error }), target: protectedRequestFailed });

const replyStopped = sample({
  clock: [chatStopRequested, chatHidden],
  source: $reply,
  filter: (reply): reply is Reply => reply !== null,
  fn: (reply) => ({
    replaceId: reply!.replaceId, message: reply!.message, controller: reply!.generation.controller, activity: finishActivity(reply!, 'stopped'),
  }),
});

const replyPartial = sample({
  clock: [replyFailed.filter({ fn: ({ error }) => errorCode(error) !== 'chat_not_found' }), replyStopped],
  filter: ({ replaceId }) => replaceId === undefined,
  fn: ({ message, activity }) => {
    const partial = { ...message };
    const reasoningBlocks = partial.reasoningBlocks?.filter(({ text }) => text.trim())
      .map((block) => ({ ...block, text: block.text.toWellFormed() }));
    if (reasoningBlocks?.length) partial.reasoningBlocks = reasoningBlocks;
    else delete partial.reasoningBlocks;
    return { message: partial, activity, replaceId: undefined };
  },
});

function hasReplyContent(message: Message) {
  return Boolean(message.reasoning || message.reasoningBlocks?.length) || hasMessageContent(message);
}

sample({ clock: replyStopped, fn: ({ controller }) => controller, target: abortFx });
$reply.reset(replyCompleted, replyFailed, replyStopped);
$messages
  .on(replyCompleted, (messages, { message, saved, replaceId }) => {
    if (saved) return saved.messages;
    if (!hasReplyContent(message)) return messages;
    return [...(replaceId === undefined ? messages : messages.slice(0, -1)), message];
  })
  .on(replyPartial, (messages, { message }) => hasReplyContent(message) ? [...messages, message] : messages);
$saved.on(replyCompleted, (chat, { saved }) => saved ?? chat);
$chats.on(replyCompleted, (chats, { saved }) => saved ? updateChatList(chats, saved) : chats);
function withoutActivity(turns: ChatActivityTurn[], promptId: number) {
  return turns.some((turn) => turn.promptId === promptId) ? turns.filter((turn) => turn.promptId !== promptId) : turns;
}
$activity
  .on(replyCompleted, (turns, { message, activity, saved }) => {
    if (saved) return saved.activity ?? [];
    const history = withoutActivity(turns, message.id - 1);
    return activity ? [...history, activity] : history;
  })
  .on(replyPartial, (turns, { activity }) => activity ? [...withoutActivity(turns, activity.promptId), activity] : turns);
export const $replyId = $reply.map((reply) => reply?.message.id ?? null);
const $liveActivity = $reply.map((reply) => reply?.activity ?? null);
const $activityWithTokenCounts = combine($activity, $archivedTokens, (turns, archived): ChatActivityTurn[] => {
  if (!archived?.counts || !Object.keys(archived.counts).length) return turns;
  return turns.map((turn) => ({
    ...turn, entries: turn.entries.map((entry) => {
      const counts = archived.counts?.[`${turn.promptId}:${entry.id}`];
      const response = entry.details.response;
      if (!counts || !response || typeof response !== 'object' || Array.isArray(response) || response.inputBreakdown) return entry;
      return { ...entry, details: { ...entry.details, response: { ...response, inputBreakdown: counts } } };
    }),
  }));
});
export const $chatActivity = combine($activityWithTokenCounts, $replyId, $liveActivity, (turns, replyId, entries) => {
  if (replyId === null) return turns;
  const promptId = replyId - 1;
  const history = withoutActivity(turns, promptId);
  return entries?.length ? [...history, { promptId, entries }] : history;
});

export const $chatError = createStore<ErrorCode | null>(null)
  .on(replyFailed, (_, { error }) => errorCode(error))
  .reset(messageSent, preparedSendStarted, replyRegenerated, variantSelected, chatOpened, chatMissing, sessionEnded);

const templateNoticeId = 'chat-template-error';
sample({
  clock: $chatError.updates,
  fn: (error) => ({
    id: templateNoticeId,
    notice: error === 'prompt_template_invalid' ? {
      tone: 'error' as const, title: 'templates.previewErrorTitle' as const, message: 'chat.templateReplyFailed' as const,
    } : undefined,
  }),
  target: notifyChatFx,
});
sample({ clock: chatHidden, fn: () => ({ id: templateNoticeId }), target: notifyChatFx });

type Editor = { id: number; texts: string[] };
const editOpened = sample({
  clock: messageEditRequested,
  source: $messages,
  filter: $chatLocked.map((locked) => !locked),
  fn: (messages, id) => messages.find((message) => message.id === id),
}).filterMap((message) => message && { id: message.id, texts: messageDraftTexts(message) });

const $editor = createStore<Editor | null>(null)
  .on(editOpened, (editor, draft) => editor?.id === draft.id ? editor : draft)
  .on(messageEditChanged, (editor, { id, index = 0, text }) => editor?.id === id
    ? { id, texts: editor.texts.map((value, part) => part === index ? text : value) }
    : editor)
  .reset(messageEditCancelled, chatOpened, chatMissing, sessionEnded);
const $editPreparationError = createStore<ErrorCode | null>(null)
  .on(preparationFailed.filter({ fn: ({ params }) => !params.reply }), (_, { error }) => errorCode(error))
  .reset(editOpened, messageEditChanged, messageEditCancelled, saveChatFx, chatOpened, sessionEnded);

const $editorCandidate = combine($editor, $messages, $chatLocked, (editor, messages, locked) => {
  if (!editor) return null;
  const original = messages.find((message) => message.id === editor.id);
  if (locked || !original) return { ...editor, update: undefined };
  const draft = editMessageText(original, editor.texts);
  const changed = (draft.text || original.image) &&
    (draft.text !== original.text || draft.toolCalls !== original.toolCalls || draft.reasoningBlocks !== original.reasoningBlocks);
  return { ...editor, update: changed ? draft : undefined };
});
export const $messageEditor = combine($editorCandidate, $editPreparationError, (editor, error) => editor && ({
  id: editor.id, texts: editor.texts, canSave: Boolean(editor.update), error,
}));
sample({
  clock: preparedMessageEditSubmitted,
  source: { editor: $editorCandidate, session: $activeSession, chat: $saved, messages: $messages },
  filter: ({ editor, session, chat }, { id }) => Boolean(session && chat && editor?.id === id && editor.update?.role === 'user'),
  fn: ({ editor, session, chat, messages }, { id, transform }): Save => ({ session: session!, id: chat!.id, revision: chat!.revision,
    messages: messages.map((message) => message.id === id ? editor!.update! : message),
    inputTransform: { id: transform.id, transformRevision: transform.transformRevision, messageId: id }, preparation: new AbortController() }),
  target: saveChatFx,
});
const messageEdited = sample({
  clock: messageEditSubmitted,
  source: $editorCandidate,
  fn: (editor, id) => editor?.id === id ? editor.update : undefined,
}).filterMap((message) => message);

const messageDeleted = sample({
  clock: messageDeleteRequested,
  source: { messages: $messages, locked: $chatLocked },
  filter: ({ messages, locked }, id) => !locked && messages.some((message) => message.id === id),
  fn: ({ messages }, id) => messages.find((message) => message.id === id),
}).filterMap((message) => message);

$messages
  .on(messageEdited, (messages, edited) => messages.map((message) => message.id === edited.id ? edited : message))
  .on(messageDeleted, (messages, { id }) => messages.filter((message) => message.id !== id));
$activity.on(messageDeleted, (turns, { id, role }) => turns.filter(({ promptId }) => promptId !== (role === 'user' ? id : id - 1)));
$editor
  .reset(messageEdited, preparedInputSaved)
  .on(messageDeleted, (editor, { id }) => editor?.id === id ? null : editor)
  .reset(activeChatDeleted);

const historyChanged = createEvent<{ reply?: Reply; gmMode?: boolean; activity?: ChatActivityTurn; replaceId?: number; draftToRecover?: string }>();
sample({ clock: messageSent, fn: ({ reply, draftToRecover }) => ({ reply, draftToRecover }), target: historyChanged });
sample({ clock: [messageEdited, messageDeleted], fn: () => ({}), target: historyChanged });
sample({
  clock: chatGmModeChanged,
  source: { locked: $chatLocked, chat: $saved },
  filter: ({ locked, chat }, gmMode) => !locked && chat !== null && chat.gmMode !== gmMode,
  fn: (_, gmMode) => ({ gmMode }),
  target: historyChanged,
});
sample({
  clock: [replyCompleted.filter({ fn: ({ saved }) => !saved }), replyPartial],
  source: $messages,
  filter: (_, { message, activity }) => hasReplyContent(message) || Boolean(activity),
  fn: (messages, { message, activity, replaceId }) => ({
    activity, replaceId, draftToRecover: messages.find(({ id }) => id === message.id - 1)?.text,
  }),
  target: historyChanged,
});
sample({
  clock: historyChanged,
  source: { session: $activeSession, chat: $saved, messages: $messages },
  filter: ({ session, chat }) => session !== null && chat !== null,
  fn: ({ session, chat, messages }, { reply, gmMode, activity, replaceId, draftToRecover }): Save =>
    ({ session: session!, id: chat!.id, revision: chat!.revision, messages, reply, gmMode, activity, replaceId, draftToRecover }),
  target: saveChatFx,
});

export const $expandedReasoning = createStore<ReadonlyMap<number, ReadonlySet<string | undefined>>>(new Map())
  .on(reasoningToggled, (expanded, { id, afterToolCallId, open }) => {
    const blocks = new Set(expanded.get(id));
    if (blocks.has(afterToolCallId) === open) return expanded;
    if (open) blocks.add(afterToolCallId);
    else blocks.delete(afterToolCallId);
    const next = new Map(expanded);
    if (blocks.size) next.set(id, blocks);
    else next.delete(id);
    return next;
  })
  .on(messageDeleted, (expanded, { id }) => {
    if (!expanded.has(id)) return expanded;
    const next = new Map(expanded);
    next.delete(id);
    return next;
  })
  .reset(chatOpened, activeChatDeleted, chatMissing, sessionEnded);

export const $chatAnnouncement = createStore<MessageKey | null>(null)
  .on(generateReplyFx, () => 'chat.announcementAnswering')
  .on(replySubagentUpdated, (_, { activeSubagents }) => {
    const count = activeSubagents?.length ?? 0;
    if (count > 1) return 'chat.subagentsWorking';
    return count ? 'chat.subagentWorking' : 'chat.announcementAnswering';
  })
  .on(replyCompleted, () => 'chat.announcementReady')
  .reset(replyFailed)
  .on(replyStopped, () => 'chat.announcementStopped')
  .on(messageEdited, () => 'chat.announcementEdited')
  .on(messageDeleted, () => 'chat.announcementDeleted')
  .reset(chatOpened, sessionEnded);

export const $replyPhase = $reply.map((reply): ReplyPhase | null => {
  if (!reply) return null;
  if (reply.activeSubagents?.length) return 'subagent';
  return reply.reasoningActive ? 'reasoning' : 'answer';
});
const noSubagents: readonly ActiveSubagent[] = [];
export const $activeSubagents = $reply.map((reply) => reply?.activeSubagents ?? noSubagents);
export const $chatRows = combine($chatMessages, $reply, (messages, reply) => reply ? [...messages, reply.message] : messages);
export const keepHistoryAtEndRequested = sample({
  clock: [replyRegenerated, replyUpdated, replyContentUpdated, replySubagentUpdated, replyCompleted, replyFailed, replyStopped, messageEdited, variantSelected],
  fn: () => undefined,
});
