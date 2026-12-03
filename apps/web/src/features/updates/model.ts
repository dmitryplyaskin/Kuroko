import type { AppUpdateCheck } from '@kuroko/contracts/appUpdates';
import { combine, createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { createBrowserPreference } from '../../shared/browser/preferences';
import { errorCode, type ErrorCode } from '../../shared/http/api';

export const updatesInitialized = createEvent();
export const updateCheckRequested = createEvent();
export const updateNoticeClosed = createEvent();
export const updateNoticeIgnored = createEvent();
export const updateNoticePreviewRequested = createEvent();
export const updateNoticePreviewClosed = createEvent();

export const $updateNoticePreview = createStore(false)
  .on(updateNoticePreviewRequested, () => true)
  .reset(updateNoticePreviewClosed, sessionStarted, sessionEnded);

const $updatesInitialized = createStore(false).on(updatesInitialized, () => true);
const automaticChecks = createBrowserPreference('kuroko-check-updates-on-startup', true, (value) => value !== 'false', String);
const ignoredVersions = createBrowserPreference<readonly string[]>('kuroko-ignored-app-updates', [],
  (value) => value?.split(',').filter(Boolean) ?? [], (versions) => versions.join(','));
export const $automaticUpdateChecks = automaticChecks.$value;
export const automaticUpdateChecksChanged = automaticChecks.changed;

type CheckState = { pending: boolean; result: AppUpdateCheck | null; error: ErrorCode | null };
type UpdateCheckRequest = { session: ActiveSession; automatic: boolean };
export const checkAppUpdateFx = createEffect(({ session }: UpdateCheckRequest) =>
  sessionRequest<AppUpdateCheck>(session, '/app/update-check', { method: 'POST' }));
const checkDone = inActiveSession(checkAppUpdateFx.done, ({ session }) => session);
const checkFailed = inActiveSession(checkAppUpdateFx.fail, ({ session }) => session);

export const $updateCheck = createStore<CheckState>({ pending: false, result: null, error: null })
  .on(checkAppUpdateFx, (state) => ({ ...state, pending: true, error: null }))
  .on(checkDone, (_, { result }) => ({ pending: false, result, error: null }))
  .on(checkFailed, (state, { params, error }) => ({ ...state, pending: false, error: params.automatic ? null : errorCode(error) }))
  .reset(sessionStarted, sessionEnded);

const automaticCheckDone = sample({
  clock: checkDone,
  source: $automaticUpdateChecks,
  filter: (enabled, { params }) => enabled && params.automatic,
  fn: (_, { result }) => result,
});
const $startupVersion = createStore<string | null>(null)
  .on(automaticCheckDone, (_, result) => result.status === 'available' ? result.version : null)
  .reset(updateNoticeClosed, sessionStarted, sessionEnded);
export const $updateNoticeVersion = combine($startupVersion, ignoredVersions.$value,
  (version, ignored) => version && !ignored.includes(version) ? version : null);

sample({
  clock: updateNoticeIgnored,
  source: { version: $updateNoticeVersion, ignored: ignoredVersions.$value },
  filter: ({ version }) => version !== null,
  fn: ({ version, ignored }) => [...ignored, version!],
  target: ignoredVersions.changed,
});

sample({
  clock: sessionStarted,
  source: { initialized: $updatesInitialized, enabled: $automaticUpdateChecks },
  filter: ({ initialized, enabled }) => initialized && enabled,
  fn: (_, session) => ({ session, automatic: true }),
  target: checkAppUpdateFx,
});

sample({
  clock: updateCheckRequested,
  source: { session: $activeSession, check: $updateCheck },
  filter: ({ session, check }) => session !== null && !check.pending,
  fn: ({ session }) => ({ session: session!, automatic: false }),
  target: checkAppUpdateFx,
});

sample({
  clock: checkFailed,
  fn: ({ params: { session }, error }) => ({ session, error }),
  target: protectedRequestFailed,
});
