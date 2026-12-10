import type { ChatStatus, ChatWarning } from '@kuroko/contracts/chat';
import { combine, createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { readBrowserStorage, writeBrowserStorageFx } from '../../shared/browser/storage';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import { changeInstructionBinding } from '../instructions/bindingsApi';
import { $selectedPersona } from '../personas/selectionModel';
import { $enabledTools } from '../tools/model';
import { chatApi } from './chatApi';
import { $chatRevision, chatInstructionBindingSaved } from './model';

type View = { id: string; session: ActiveSession; controller: AbortController; storageKey: string };
type IgnoredWarnings = Partial<Record<ChatWarning['kind'], string>>;

export const chatStatusOpened = createEvent<string>();
export const chatStatusClosed = createEvent();
export const chatStatusRefreshed = createEvent();
export const chatWarningIgnored = createEvent<ChatWarning>();
export const chatInstructionChanged = createEvent<string | null>();

const opened = sample({
  clock: chatStatusOpened, source: $activeSession, filter: (session) => session !== null,
  fn: (session, id): View => ({ id, session: session!, controller: new AbortController(), storageKey: `kuroko:chat-status:${session!.user.id}:${id}` }),
});
const $view = createStore<View | null>(null).on(opened, (_, view) => view).reset(chatStatusClosed, sessionEnded);
const closeFx = createEffect((view: View) => view.controller.abort());
sample({ clock: [chatStatusClosed, sessionEnded], source: $view, batch: false, filter: (view): view is View => view !== null, target: closeFx });

const readStatusFx = createEffect(({ view }: { view: View }) => chatApi.status(view.session, view.id, view.controller.signal));
sample({
  clock: [opened, chatStatusRefreshed, $chatRevision.updates, $selectedPersona.updates, $enabledTools.updates], source: $view,
  filter: (view): view is View => view !== null,
  fn: (view) => ({ view: view! }), target: readStatusFx,
});
const $request = createStore<{ view: View } | null>(null).on(readStatusFx, (_, request) => request).reset(chatStatusClosed, sessionEnded);
const loaded = sample({ clock: readStatusFx.done, source: $request, filter: (request, { params }) => request === params, fn: (_, done) => done });
const failed = sample({ clock: readStatusFx.fail, source: $request, filter: (request, { params }) => request === params, fn: (_, fail) => fail });
$request.reset(loaded, failed);
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.view.session, error }), target: protectedRequestFailed });

const $status = createStore<ChatStatus | null>(null).on(loaded, (_, { result }) => result).reset(opened, chatStatusClosed, sessionEnded);
const $failed = createStore(false).on(failed, () => true).reset(opened, loaded, chatStatusClosed, sessionEnded);

type InstructionWrite = { view: View; presetId: string | null; expectedPresetId: string | null };
const saveInstructionFx = createEffect(({ view, presetId, expectedPresetId }: InstructionWrite) =>
  changeInstructionBinding(view.session, { chatId: view.id }, { scope: 'chat', presetId, expectedPresetId }));
const instructionSaved = inActiveSession(saveInstructionFx.done, ({ view }) => view.session);
const instructionFailed = inActiveSession(saveInstructionFx.fail, ({ view }) => view.session);
const $instructionWrite = createStore<InstructionWrite | null>(null).on(saveInstructionFx, (_, request) => request)
  .on([instructionSaved, instructionFailed], (request, { params }) => request === params ? null : request)
  .reset(opened, chatStatusClosed, sessionEnded);
const currentInstructionFailure = sample({ clock: instructionFailed, source: $view,
  filter: (view, { params }) => view === params.view, fn: (_, failure) => failure });
const $instructionError = createStore<ErrorCode | null>(null)
  .on(currentInstructionFailure, (_, { error }) => errorCode(error)).reset(saveInstructionFx, opened, chatStatusClosed, sessionEnded);
sample({
  clock: chatInstructionChanged, source: { view: $view, status: $status, write: $instructionWrite },
  filter: ({ view, status, write }, presetId) => Boolean(view && status?.instructions && !write &&
    status.instructions.chatPresetId !== presetId && (presetId === null || status.instructions.choices.some(({ id }) => id === presetId))),
  fn: ({ view, status }, presetId) => ({ view: view!, presetId, expectedPresetId: status!.instructions.chatPresetId }),
  target: saveInstructionFx,
});
sample({ clock: [instructionSaved, currentInstructionFailure], source: $view,
  filter: (view, { params }) => view === params.view, fn: () => undefined, target: chatStatusRefreshed });
sample({ clock: instructionSaved, source: $view, filter: (view, { params }) => view === params.view,
  fn: (_, { params }) => params.view.id, target: chatInstructionBindingSaved });
sample({ clock: currentInstructionFailure,
  fn: ({ params, error }) => ({ session: params.view.session, error }), target: protectedRequestFailed });
const readIgnoredFx = createEffect(({ storageKey }: View): IgnoredWarnings => {
  try {
    const value = JSON.parse(readBrowserStorage(storageKey) ?? '{}') as IgnoredWarnings | null;
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
});
sample({ clock: opened, target: readIgnoredFx });
const ignoredLoaded = sample({ clock: readIgnoredFx.done, source: $view, filter: (view, { params }) => view === params, fn: (_, { result }) => result });
const $ignored = createStore<IgnoredWarnings>({}).on(ignoredLoaded, (_, warnings) => warnings)
  .on(chatWarningIgnored, (warnings, { kind, key }) => ({ ...warnings, [kind]: key })).reset(opened, chatStatusClosed, sessionEnded);
sample({ clock: chatWarningIgnored, source: { view: $view, ignored: $ignored }, filter: ({ view }) => view !== null,
  fn: ({ view, ignored }) => ({ key: view!.storageKey, value: JSON.stringify(ignored) }), target: writeBrowserStorageFx });

export const $chatStatus = combine($status, $ignored, $request, $failed, $instructionWrite, $instructionError,
  (status, ignored, request, failed, instructionWrite, instructionError) => ({
  warnings: status?.warnings.filter(({ kind, key }) => ignored[kind] !== key) ?? [],
  connectionIssue: status?.connectionIssue,
  usesWorldSearch: status?.usesWorldSearch ?? false,
  unchecked: status === null,
  pending: request !== null,
  failed,
  instructions: status?.instructions,
  instructionPending: instructionWrite !== null,
  instructionError,
}));
