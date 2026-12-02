import type { ApplyChatMemoryReview, ChatMemory } from '@kuroko/contracts/chatMemory';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import { chatApi } from './chatApi';
import { $chatId, $chatLocked, $chatRevision, chatHidden } from './model';

type View = { chatId: string; session: ActiveSession; controller: AbortController };
type Request = { view: View } & ({ kind: 'load' | 'review' } | { kind: 'apply'; body: ApplyChatMemoryReview });
type Panel = { data: ChatMemory | null; error: ErrorCode | null; selected: string[] };

export const chatMemoryOpened = createEvent<string>();
export const chatMemoryClosed = createEvent();
export const chatMemoryRefreshRequested = createEvent();
export const chatMemoryReviewRequested = createEvent();
export const chatMemoryProposalToggled = createEvent<string>();
export const chatMemoryApplyRequested = createEvent();

const opened = sample({ clock: chatMemoryOpened, source: $activeSession, filter: (session) => session !== null,
  fn: (session, chatId): View => ({ session: session!, chatId, controller: new AbortController() }) });
const $view = createStore<View | null>(null);
const otherChatOpened = sample({ clock: $chatId.updates, source: $view, filter: (view, id) => Boolean(view && view.chatId !== id) });
const closed = [chatMemoryClosed, sessionEnded, otherChatOpened, chatHidden];
const abortFx = createEffect((view: View) => view.controller.abort());
sample({ clock: closed, source: $view, batch: false, filter: (view): view is View => view !== null, target: abortFx });
$view.on(opened, (_, view) => view).reset(...closed);

const requestFx = createEffect((request: Request) => {
  const { session, chatId, controller } = request.view;
  if (request.kind === 'apply') return chatApi.applyMemoryReview(session, chatId, request.body, controller.signal);
  if (request.kind === 'review') return chatApi.reviewMemory(session, chatId, controller.signal);
  return chatApi.memory(session, chatId, controller.signal);
});
const $request = createStore<Request | null>(null).on(requestFx, (_, request) => request).reset(opened, ...closed);
const done = sample({ clock: inActiveSession(requestFx.done, ({ view }) => view.session), source: $request,
  filter: (request, { params }) => request === params, fn: (_, result) => result });
const failed = sample({ clock: inActiveSession(requestFx.fail, ({ view }) => view.session), source: $request,
  filter: (request, { params }) => request === params, fn: (_, failure) => failure });
$request.reset(done, failed);
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.view.session, error }), target: protectedRequestFailed });

const blank: Panel = { data: null, error: null, selected: [] };
export const $chatMemoryPanel = createStore(blank)
  .on(done, (panel, { result }) => ({ data: result, error: null,
    selected: panel.data?.review?.id === result.review?.id
      ? panel.selected.filter((id) => result.review?.proposals.some((proposal) => proposal.id === id)) : [] }))
  .on(failed, (panel, { error }) => ({ ...panel, error: errorCode(error) }))
  .on(chatMemoryProposalToggled, (panel, id) => panel.data?.review?.proposals.some((proposal) => proposal.id === id)
    ? { ...panel, selected: panel.selected.includes(id) ? panel.selected.filter((item) => item !== id) : [...panel.selected, id] } : panel)
  .reset(opened, ...closed);

const requestState = { view: $view, request: $request };
sample({ clock: [opened, chatMemoryRefreshRequested, $chatRevision.updates], source: requestState,
  filter: ({ view, request }) => Boolean(view && !request), fn: ({ view }): Request => ({ view: view!, kind: 'load' }), target: requestFx });
sample({ clock: chatMemoryReviewRequested, source: { ...requestState, locked: $chatLocked },
  filter: ({ view, request, locked }) => Boolean(view && !request && !locked),
  fn: ({ view }): Request => ({ view: view!, kind: 'review' }), target: requestFx });
sample({ clock: chatMemoryApplyRequested, source: { ...requestState, panel: $chatMemoryPanel, locked: $chatLocked },
  filter: ({ view, request, panel, locked }) => Boolean(view && !request && !locked && panel.selected.length && panel.data?.review?.phase === 'ready'),
  fn: ({ view, panel }): Request => ({ view: view!, kind: 'apply', body: { reviewId: panel.data!.review!.id, revision: panel.data!.revision,
    proposalIds: panel.selected } }), target: requestFx });

export const $chatMemoryVisible = $view.map((view) => view !== null);
export const $chatMemoryRequest = $request.map((request) => request?.kind ?? null);
