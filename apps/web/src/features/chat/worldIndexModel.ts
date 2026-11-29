import type { WorldIndexAction, WorldIndexStatus } from '@kuroko/contracts/worldSearchSettings';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';

type View = { session: ActiveSession; realmId: string };
type Request = { view: View; action?: WorldIndexAction };

export const worldIndexOpened = createEvent<string>();
export const worldIndexClosed = createEvent();
export const worldIndexRefreshed = createEvent();
export const worldIndexActionRequested = createEvent<WorldIndexAction>();

const open = sample({
  clock: worldIndexOpened, source: $activeSession, filter: (session) => session !== null,
  fn: (session, realmId): View => ({ realmId, session: session! }),
});
const reset = [worldIndexClosed, sessionStarted, sessionEnded];
const $view = createStore<View | null>(null).on(open, (_, view) => view).reset(...reset);

const requestFx = createEffect(({ view, action }: Request) => sessionRequest<WorldIndexStatus | null>(
  view.session, `/realms/${encodeURIComponent(view.realmId)}/embedding-index`, action && { method: 'POST', body: action },
));
const done = sample({ clock: requestFx.done, source: $view,
  filter: (view, { params }) => view === params.view, fn: (_, result) => result });
const failed = sample({ clock: requestFx.fail, source: $view,
  filter: (view, { params }) => view === params.view, fn: (_, result) => result });

export const $worldIndexStatus = createStore<WorldIndexStatus | null>(null)
  .on(done, (_, { result }) => result).reset(open, ...reset);
export const $worldIndexPending = createStore(false).on(requestFx, () => true).reset(done, failed, open, ...reset);
export const $worldIndexError = createStore<ErrorCode | null>(null)
  .on(failed, (_, { error }) => errorCode(error))
  .reset(open, ...reset)
  .on(requestFx, (error, { action }) => action ? null : error);
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.view.session, error }), target: protectedRequestFailed });

sample({ clock: open, fn: (view): Request => ({ view }), target: requestFx });
const source = { view: $view, pending: $worldIndexPending };
sample({ clock: worldIndexRefreshed, source, filter: ({ view, pending }) => view !== null && !pending,
  fn: ({ view }): Request => ({ view: view! }), target: requestFx });
sample({ clock: worldIndexActionRequested, source, filter: ({ view, pending }) => view !== null && !pending,
  fn: ({ view }, action): Request => ({ view: view!, action }), target: requestFx });
sample({ clock: failed, filter: ({ params, error }) => Boolean(params.action) && errorCode(error) === 'world_index_conflict',
  fn: () => undefined, target: worldIndexRefreshed });
