import { defaultSceneWorkerTriggers, type SavedWorker, type WorkerDraft, type WorkerUpdate, type WorkersState } from '@kuroko/contracts/workers';
import { createEffect, createEvent, createStore, merge, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';

const path = '/settings/workers';
type Action = { kind: 'load'; foreground: boolean } |
  { kind: 'create'; draft: WorkerDraft } |
  { kind: 'update'; id: string; revision: number; change: WorkerUpdate; closeEditor?: boolean } |
  { kind: 'remove'; id: string; revision: number } |
  { kind: 'retry'; id: string };
export type WorkerMutation = Exclude<Action, { kind: 'load' }>;
type Request = { session: ActiveSession; action: Action };

export const workersOpened = createEvent();
export const workersPollRequested = createEvent();
export const workerEditorOpened = createEvent<SavedWorker | undefined>();
export const workerEditorClosed = createEvent();
export const workerDraftChanged = createEvent<Partial<WorkerDraft>>();
export const workerDraftDiscarded = createEvent();
export const workerActionRequested = createEvent<WorkerMutation>();

const requestFx = createEffect(({ session, action }: Request) => {
  if (action.kind === 'load') return sessionRequest<WorkersState>(session, path);
  if (action.kind === 'create') return sessionRequest<WorkersState>(session, path, { method: 'POST', body: action.draft });
  const endpoint = `${path}/${encodeURIComponent(action.id)}`;
  if (action.kind === 'retry') return sessionRequest<WorkersState>(session, `${endpoint}/retry`, { method: 'POST' });
  if (action.kind === 'remove') return sessionRequest<WorkersState>(session, endpoint, { method: 'DELETE', body: { revision: action.revision } });
  return sessionRequest<WorkersState>(session, endpoint, { method: 'PUT', body: { ...action.change, revision: action.revision } });
});

const sessions = [sessionStarted, sessionEnded];
const $request = createStore<Request | null>(null).on(requestFx, (_, request) => request).reset(...sessions);
const done = sample({ clock: inActiveSession(requestFx.done, ({ session }) => session), source: $request,
  filter: (current, { params }) => current === params, fn: (_, completion) => completion });
const failed = sample({ clock: inActiveSession(requestFx.fail, ({ session }) => session), source: $request,
  filter: (current, { params }) => current === params, fn: (_, completion) => completion });
$request.reset(done, failed);

export const $workersState = createStore<WorkersState | null>(null).on(done, (_, { result }) => result).reset(...sessions);
export const $workersError = createStore<ErrorCode | null>(null)
  .on(requestFx, (error, { action }) => action.kind === 'load' && !action.foreground ? error : null)
  .on(failed, (error, { params: { action }, error: failure }) => action.kind === 'load' && !action.foreground ? error : errorCode(failure))
  .reset(workerEditorOpened, workerEditorClosed, workerDraftDiscarded, ...sessions);
export const $workersBusy = $request.map((request) => request?.action.kind === 'load' ? null : request?.action.kind ?? null);

const finishedEditing = done.filter({ fn: ({ params: { action } }) => action.kind === 'create' ||
  action.kind === 'remove' || (action.kind === 'update' && Boolean(action.closeEditor)) });
export const $workerEditing = createStore<{ saved?: SavedWorker; initial: WorkerDraft; draft: WorkerDraft } | null>(null)
  .on(workerEditorOpened, (_, saved) => {
    const initial: WorkerDraft = saved
      ? { name: saved.name, type: saved.type, enabled: saved.enabled, presetId: saved.presetId,
        mode: saved.mode, instruction: saved.instruction, triggers: saved.triggers, automaticContext: saved.automaticContext }
      : { name: '', type: 'scene', enabled: false, presetId: null, mode: 'standard', instruction: '', triggers: defaultSceneWorkerTriggers };
    return { saved, initial, draft: initial };
  })
  .on(workerDraftChanged, (editing, change) => editing && ({ ...editing, draft: { ...editing.draft, ...change } }))
  .on(workerDraftDiscarded, (editing) => editing && ({ ...editing, draft: editing.initial }))
  .reset(workerEditorClosed, finishedEditing, ...sessions);
export const $workerEditorDirty = $workerEditing.map((editing) =>
  Boolean(editing && JSON.stringify(editing.initial) !== JSON.stringify(editing.draft)));

const requested = merge<Action>([
  workersOpened.map(() => ({ kind: 'load', foreground: true })),
  workersPollRequested.map(() => ({ kind: 'load', foreground: false })),
  workerActionRequested,
]);

sample({ clock: requested, source: { session: $activeSession, request: $request, state: $workersState },
  filter: ({ session, request, state }, action) => Boolean(session && (
    action.kind === 'load' ? !request && (action.foreground || state) : state && (!request || request.action.kind === 'load')
  )),
  fn: ({ session }, action): Request => ({ session: session!, action }), target: requestFx });
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });
