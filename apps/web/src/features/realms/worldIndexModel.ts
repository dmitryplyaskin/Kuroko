import type { WorldIndexAction, WorldIndexState } from '@kuroko/contracts/worldSearchSettings';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import { notify } from '../../shared/notifications/notifications';

type View = { session: ActiveSession; realmId: string };
type Request = { view: View; action?: WorldIndexAction };
const selectionNoticeFx = createEffect((action: 'use' | 'use-default') => notify({
  tone: 'success',
  message: action === 'use' ? 'worldIndex.useConfirmed' : 'worldIndex.defaultConfirmed',
}));
const deletionNoticeFx = createEffect((success: boolean) => notify({
  tone: success ? 'success' : 'error', message: success ? 'worldIndex.deleted' : 'worldIndex.deleteFailed',
}));

function createWorldIndexModel() {
  const opened = createEvent<string>();
  const closed = createEvent();
  const refreshed = createEvent();
  const requested = createEvent<WorldIndexAction>();

  const open = sample({
    clock: opened, source: $activeSession, filter: (session) => session !== null,
    fn: (session, realmId): View => ({ realmId, session: session! }),
  });
  const reset = [closed, sessionStarted, sessionEnded];
  const $view = createStore<View | null>(null).on(open, (_, view) => view).reset(...reset);

  const requestFx = createEffect(({ view, action }: Request) => sessionRequest<WorldIndexState>(
    view.session, `/realms/${encodeURIComponent(view.realmId)}/embedding-index`, action && { method: 'POST', body: action },
  ));
  const done = sample({ clock: requestFx.done, source: $view,
    filter: (view, { params }) => view === params.view, fn: (_, result) => result });
  const failed = sample({ clock: requestFx.fail, source: $view,
    filter: (view, { params }) => view === params.view, fn: (_, result) => result });

  const $state = createStore<WorldIndexState | null>(null).on(done, (_, { result }) => result).reset(open, ...reset);
  const $pending = createStore(false).on(requestFx, () => true).reset(done, failed, open, ...reset);
  const $error = createStore<ErrorCode | null>(null)
    .on(failed, (_, { error }) => errorCode(error))
    .on(done, (error, { params }) => !params.action && error === 'world_index_conflict' ? error : null)
    .on(requestFx, (error, { action }) => action ? null : error)
    .reset(open, ...reset);
  const $deleting = createStore<string | null>(null)
    .on(done.filterMap(({ params }) => params.action?.action === 'delete' ? params.action.profile : undefined), (_, profile) => profile)
    .reset(open, ...reset);
  const deletionFinished = sample({
    clock: done, source: $deleting,
    filter: (profile, { result }) => Boolean(profile && (result.removal?.profile === profile
      ? result.removal.status === 'failed' : !result.stored.some((item) => item.profile === profile))),
    fn: (profile, { result }) => result.removal?.profile !== profile || result.removal.status !== 'failed',
  });
  $deleting.reset(deletionFinished);

  sample({ clock: deletionFinished, target: deletionNoticeFx });
  sample({ clock: failed, filter: ({ params }) => params.action?.action === 'delete', fn: () => false, target: deletionNoticeFx });
  sample({ clock: failed, fn: ({ params, error }) => ({ session: params.view.session, error }), target: protectedRequestFailed });
  sample({ clock: done.filterMap(({ params: { action } }) =>
    action?.action === 'use' || action?.action === 'use-default' ? action.action : undefined), target: selectionNoticeFx });
  sample({ clock: open, fn: (view): Request => ({ view }), target: requestFx });
  const source = { view: $view, pending: $pending };
  sample({ clock: refreshed, source, filter: ({ view, pending }) => view !== null && !pending,
    fn: ({ view }): Request => ({ view: view! }), target: requestFx });
  sample({ clock: requested, source, filter: ({ view, pending }) => view !== null && !pending,
    fn: ({ view }, action): Request => ({ view: view!, action }), target: requestFx });
  sample({ clock: failed, filter: ({ params, error }) => Boolean(params.action) && errorCode(error) === 'world_index_conflict',
    fn: () => undefined, target: refreshed });

  return { $state, $pending, $error, opened, closed, refreshed, requested };
}

export const chatWorldIndex = createWorldIndexModel();
export const realmEditorWorldIndex = createWorldIndexModel();

export function hasIncompatibleWorldIndex(state: WorldIndexState | null) {
  if (state?.state !== 'different' && state?.state !== 'missing') return false;
  const { model } = state;
  const stored = state.stored.filter((index) => index.status !== 'incomplete');
  if (model.profile) return stored.length > 0 && stored.every((index) => index.profile !== model.profile);
  const known = stored.flatMap((index) => index.model ?? []);
  return known.length > 0 && known.every((index) => index.provider !== model.provider || index.model !== model.model);
}
