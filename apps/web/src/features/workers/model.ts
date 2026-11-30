import { sceneWorkerInstructionLimit, type SceneTrackingMode, type SceneWorkerUpdate, type WorkersState } from '@kuroko/contracts/workers';
import { combine, createEffect, createEvent, createStore, merge, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';

const path = '/settings/workers';
type Action = { kind: 'load'; foreground: boolean } | { kind: 'update'; change: SceneWorkerUpdate } | { kind: 'retry' };
type Request = { session: ActiveSession; action: Action };

export const workersOpened = createEvent();
export const workersPollRequested = createEvent();
export const sceneWorkerChanged = createEvent<SceneWorkerUpdate>();
export const sceneWorkerRetryRequested = createEvent();
export const sceneInstructionEdited = createEvent<string>();
export const sceneTrackingModeEdited = createEvent<SceneTrackingMode>();
export const sceneInstructionDiscarded = createEvent();
export const sceneInstructionSaveRequested = createEvent();

const requestFx = createEffect(({ session, action }: Request) => {
  if (action.kind === 'update') return sessionRequest<WorkersState>(session, `${path}/scene`, { method: 'PUT', body: action.change });
  if (action.kind === 'retry') return sessionRequest<WorkersState>(session, `${path}/scene/retry`, { method: 'POST' });
  return sessionRequest<WorkersState>(session, path);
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
  .reset(...sessions);
export const $workersBusy = $request.map((request) => {
  const action = request?.action;
  if (action?.kind === 'update') return action.change.instruction === undefined && action.change.mode === undefined ? 'update' : 'instruction';
  return action?.kind === 'retry' ? 'retry' : null;
});

const instructionSaved = done.filter({ fn: ({ params: { action } }) => action.kind === 'update' &&
  (action.change.instruction !== undefined || action.change.mode !== undefined) });
const $instructionEdit = createStore<string | null>(null)
  .on(sceneInstructionEdited, (_, text) => text)
  .on(instructionSaved, (edit, { result }) => edit?.trim() === result.scene.instruction ? null : edit)
  .reset(sceneInstructionDiscarded, ...sessions);
export const $sceneInstruction = combine($workersState, $instructionEdit, (state, edit) => edit ?? state?.scene.instruction ?? '');
const $modeEdit = createStore<SceneTrackingMode | null>(null)
  .on(sceneTrackingModeEdited, (_, mode) => mode)
  .on(instructionSaved, (edit, { result }) => edit === result.scene.mode ? null : edit)
  .reset(sceneInstructionDiscarded, ...sessions);
const $savedMode = $workersState.map((state): SceneTrackingMode => state?.scene.mode ?? (state?.scene.instruction ? 'custom' : 'standard'));
export const $sceneTrackingMode = combine($savedMode, $modeEdit, (saved, edit) => edit ?? saved);
export const $sceneInstructionDirty = combine($workersState, $savedMode, $sceneTrackingMode, $sceneInstruction,
  (state, savedMode, mode, draft) => Boolean(state && (mode !== savedMode || draft.trim() !== state.scene.instruction)));
export const $sceneTrackingValid = combine($sceneTrackingMode, $sceneInstruction, (mode, instruction) =>
  (mode === 'standard' || Boolean(instruction.trim())) && instruction.length <= sceneWorkerInstructionLimit && instruction.isWellFormed());
export const $sceneInstructionSaved = createStore(false).on(instructionSaved, () => true)
  .reset(sceneInstructionEdited, sceneTrackingModeEdited, sceneInstructionDiscarded, workersOpened, ...sessions);

const submitInstruction = sample({ clock: sceneInstructionSaveRequested,
  source: { draft: $sceneInstruction, mode: $sceneTrackingMode, dirty: $sceneInstructionDirty, valid: $sceneTrackingValid },
  filter: ({ dirty, valid }) => dirty && valid,
  fn: ({ draft, mode }): SceneWorkerUpdate => ({ mode, instruction: draft.trim() }) });

const requested = merge<Action>([
  workersOpened.map(() => ({ kind: 'load', foreground: true })),
  workersPollRequested.map(() => ({ kind: 'load', foreground: false })),
  merge([sceneWorkerChanged, submitInstruction]).map((change) => ({ kind: 'update', change })),
  sceneWorkerRetryRequested.map(() => ({ kind: 'retry' })),
]);

sample({ clock: requested, source: { session: $activeSession, request: $request, state: $workersState },
  filter: ({ session, request, state }, action) => Boolean(session && (
    action.kind === 'load' ? !request && (action.foreground || state) : state && (!request || request.action.kind === 'load')
  )),
  fn: ({ session }, action): Request => ({ session: session!, action }), target: requestFx });
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });
