import type { ChatWorkersStatus } from '@kuroko/contracts/workers';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { chatApi } from './chatApi';
import { $chatRevision } from './model';

type View = { chatId: string; session: ActiveSession; controller: AbortController };
type Request = { view: View; details: boolean };

export const chatWorkersWatched = createEvent<string>();
export const chatWorkersUnwatched = createEvent();
export const chatWorkersRefreshRequested = createEvent();
export const chatWorkersDetailsChanged = createEvent<boolean>();

const opened = sample({ clock: chatWorkersWatched, source: $activeSession,
  filter: (session) => session !== null,
  fn: (session, chatId): View => ({ chatId, session: session!, controller: new AbortController() }) });
const closed = [chatWorkersUnwatched, sessionEnded];
const $view = createStore<View | null>(null).on(opened, (_, view) => view).reset(...closed);
const closeFx = createEffect((view: View) => view.controller.abort());
sample({ clock: closed, source: $view, batch: false, filter: (view): view is View => view !== null, target: closeFx });

const $details = createStore(false).on(chatWorkersDetailsChanged, (_, details) => details).reset(opened, ...closed);
const loadFx = createEffect(({ view, details }: Request) => chatApi.workerStatus(view.session, view.chatId, details, view.controller.signal));
const $request = createStore<Request | null>(null).on(loadFx, (_, request) => request).reset(...closed);
sample({ clock: [opened, chatWorkersRefreshRequested, chatWorkersDetailsChanged, $chatRevision.updates], source: { view: $view, details: $details, request: $request },
  filter: ({ view, details, request }) => Boolean(view && (view !== request?.view || details !== request.details)),
  fn: ({ view, details }): Request => ({ view: view!, details }), target: loadFx });

const loaded = sample({ clock: inActiveSession(loadFx.done, ({ view }) => view.session), source: $request,
  filter: (request, { params }) => request === params, fn: (_, done) => done });
const failed = sample({ clock: inActiveSession(loadFx.fail, ({ view }) => view.session), source: $request,
  filter: (request, { params }) => request === params, fn: (_, fail) => fail });
$request.reset(loaded, failed);
$details.on(loaded, (details, { result }) => result.workers.length > 0 && details);
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.view.session, error }), target: protectedRequestFailed });

export const $chatWorkerStatus = createStore<(ChatWorkersStatus & { chatId: string }) | null>(null)
  .on(loaded, (_, { params, result }) => ({ chatId: params.view.chatId, ...result })).reset(opened, ...closed);
export const $chatWorkersCheckFailed = createStore(false).on(failed, () => true).reset(opened, loaded, ...closed);
