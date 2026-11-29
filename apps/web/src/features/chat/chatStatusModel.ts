import type { ChatStatus, ChatWarning } from '@kuroko/contracts/chat';
import { combine, createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { readBrowserStorage, writeBrowserStorageFx } from '../../shared/browser/storage';
import { $selectedPersona } from '../personas/selectionModel';
import { $enabledTools } from '../tools/model';
import { chatApi } from './chatApi';
import { $chatRevision } from './model';

type View = { id: string; session: ActiveSession; controller: AbortController; storageKey: string };
type IgnoredWarnings = Partial<Record<ChatWarning['kind'], string>>;

export const chatStatusOpened = createEvent<string>();
export const chatStatusClosed = createEvent();
export const chatStatusRefreshed = createEvent();
export const chatWarningIgnored = createEvent<ChatWarning>();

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

export const $chatStatus = combine($status, $ignored, $request, $failed, (status, ignored, request, failed) => ({
  warnings: status?.warnings.filter(({ kind, key }) => ignored[kind] !== key) ?? [],
  usesWorldSearch: status?.usesWorldSearch ?? false,
  unchecked: status === null,
  pending: request !== null,
  failed,
}));
