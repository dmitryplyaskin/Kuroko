import type { AppUpdateCheck } from '@kuroko/contracts/appUpdates';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';

export const updateCheckRequested = createEvent();

type CheckState =
  | { status: 'idle' | 'checking' }
  | { status: 'done'; result: AppUpdateCheck }
  | { status: 'failed'; error: ErrorCode };

const checkFx = createEffect((session: ActiveSession) =>
  sessionRequest<AppUpdateCheck>(session, '/app/update-check', { method: 'POST' }));
const checkDone = inActiveSession(checkFx.done, (session) => session);
const checkFailed = inActiveSession(checkFx.fail, (session) => session);

export const $updateCheck = createStore<CheckState>({ status: 'idle' })
  .on(checkFx, () => ({ status: 'checking' }))
  .on(checkDone, (_, { result }) => ({ status: 'done', result }))
  .on(checkFailed, (_, { error }) => ({ status: 'failed', error: errorCode(error) }))
  .reset(sessionStarted, sessionEnded);

sample({
  clock: updateCheckRequested,
  source: { session: $activeSession, check: $updateCheck },
  filter: ({ session, check }) => session !== null && check.status !== 'checking',
  fn: ({ session }) => session!,
  target: checkFx,
});

sample({
  clock: checkFailed,
  fn: ({ params: session, error }) => ({ session, error }),
  target: protectedRequestFailed,
});
