import { createEffect, createEvent, createStore, sample } from 'effector';
import { browserPluginPayload, readBrowserPluginPackage, frontendPluginPackageByteLimit, type BrowserPluginPackage,
  type ConfirmGitHubPluginRequest, type GitHubPluginPreview, type GitHubPluginUpdate, type PreviewGitHubPluginRequest } from '@kuroko/contracts/frontendPlugin';
import { CodedError } from '@kuroko/contracts/errors';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import { reloadWithConfirmation } from '../../platform/browser/reload';

const storageKey = 'kuroko-disabled-plugins-v1';
export const pluginSearchChanged = createEvent<string>();
export const pluginDetailsToggled = createEvent<string>();
export const $pluginSearch = createStore('').on(pluginSearchChanged, (_, query) => query).reset(sessionEnded);
export const $expandedPluginDetails = createStore<ReadonlySet<string>>(new Set()).on(pluginDetailsToggled, (current, id) => {
  const next = new Set(current);
  if (next.has(id)) next.delete(id); else next.add(id);
  return next;
}).reset(sessionEnded);

export function parseDisabledPlugins(value: string | null): string[] {
  try {
    const parsed: unknown = value === null ? [] : JSON.parse(value);
    return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === 'string'))] : [];
  } catch {
    return [];
  }
}

export function readDisabledPlugins(): string[] {
  try { return parseDisabledPlugins(window.localStorage.getItem(storageKey)); }
  catch { return []; }
}

export const pluginChangeRequested = createEvent<{ id: string; required: boolean; enabled: boolean; hasUnsavedChanges: boolean; confirmMessage: string }>();
const changePluginFx = createEffect(({ id, required, enabled, hasUnsavedChanges, confirmMessage }: {
  id: string; required: boolean; enabled: boolean; hasUnsavedChanges: boolean; confirmMessage: string;
}) => {
  if (required) return;
  reloadWithConfirmation(hasUnsavedChanges, confirmMessage, () => {
    const disabled = new Set(readDisabledPlugins());
    if (enabled) disabled.delete(id); else disabled.add(id);
    window.localStorage.setItem(storageKey, JSON.stringify([...disabled]));
  });
});
export const $pluginChangeFailed = createStore(false)
  .on(changePluginFx.fail, () => true)
  .reset(pluginChangeRequested);
sample({ clock: pluginChangeRequested, target: changePluginFx });


export const pluginFileSelected = createEvent<File>();
export const pluginInstallCancelled = createEvent();
export const pluginInstallRequested = createEvent<{ hasUnsavedChanges: boolean; confirmMessage: string; previousSha256?: string }>();
export const pluginRemoveRequested = createEvent<{ id: string; sha256: string; hasUnsavedChanges: boolean; confirmMessage: string }>();
type GitHubLookup = { kind: 'url'; url: string } | { kind: 'update'; id: string };
type GitHubLookupState = { lookup: GitHubLookup } & (
  { status: 'pending' } | { status: 'ready'; preview: GitHubPluginPreview | null } | { status: 'failed'; error: ErrorCode });
export const githubLookupRequested = createEvent<GitHubLookup>();
export const githubInstallRequested = createEvent<{ hasUnsavedChanges: boolean; confirmMessage: string }>();

const githubLookupFx = createEffect(async ({ session, lookup }: { session: ActiveSession; lookup: GitHubLookup }) => {
  if (lookup.kind === 'url') return sessionRequest<GitHubPluginPreview>(session, '/frontend-plugins/github/preview',
    { method: 'POST', body: { url: lookup.url } satisfies PreviewGitHubPluginRequest, timeoutMs: 35_000 });
  const { update } = await sessionRequest<GitHubPluginUpdate>(session, `/frontend-plugins/${encodeURIComponent(lookup.id)}/github-update`, { timeoutMs: 35_000 });
  return update;
});
const githubLookupDone = inActiveSession(githubLookupFx.done, ({ session }) => session);
const githubLookupFailed = inActiveSession(githubLookupFx.fail, ({ session }) => session);
export const $githubLookup = createStore<GitHubLookupState | null>(null)
  .on(githubLookupRequested, (_, lookup) => ({ lookup, status: 'pending' }))
  .on(githubLookupDone, (current, { params: { lookup }, result }) => current?.lookup === lookup ? { lookup, status: 'ready', preview: result } : current)
  .on(githubLookupFailed, (current, { params: { lookup }, error }) => current?.lookup === lookup ? { lookup, status: 'failed', error: errorCode(error) } : current)
  .reset(pluginFileSelected, pluginInstallCancelled, sessionEnded);
sample({ clock: githubLookupRequested, source: $activeSession, filter: (session) => session !== null,
  fn: (session, lookup) => ({ session: session!, lookup }), target: githubLookupFx });
sample({ clock: githubLookupFailed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });

const readPluginFileFx = createEffect(async ({ file }: { file: File; session: ActiveSession }) => {
  if (file.size > frontendPluginPackageByteLimit * 1.5) throw new CodedError('plugin_package_invalid');
  const input: unknown = JSON.parse(await file.text());
  const pkg = readBrowserPluginPackage(input);
  if (!pkg) throw new CodedError('plugin_package_invalid');
  const data = new TextEncoder().encode(`${JSON.stringify(pkg.manifest)}\0${browserPluginPayload(pkg)}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return { pkg, sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('') };
});
const $selectedFile = createStore<File | null>(null).on(pluginFileSelected, (_, file) => file).reset(githubLookupRequested, pluginInstallCancelled, sessionEnded);
const fileRead = inActiveSession(readPluginFileFx.done, ({ session }) => session);
const fileReadFailed = inActiveSession(readPluginFileFx.fail, ({ session }) => session);
const currentFileRead = sample({ clock: fileRead, source: $selectedFile, filter: (file, { params }) => file === params.file, fn: (_, { result }) => result });
const currentFileFailed = sample({ clock: fileReadFailed, source: $selectedFile, filter: (file, { params }) => file === params.file });
export const $pluginPackage = createStore<{ pkg: BrowserPluginPackage; sha256: string } | null>(null)
  .on(currentFileRead, (_, value) => value)
  .reset(pluginFileSelected, githubLookupRequested, pluginInstallCancelled, sessionEnded);
export const $pluginFileError = createStore(false).on(currentFileFailed, () => true)
  .reset(pluginFileSelected, githubLookupRequested, pluginInstallCancelled, sessionEnded);

const changeInstalledPluginFx = createEffect(async (input: {
  session: ActiveSession; action: { kind: 'install'; pkg: BrowserPluginPackage; previousSha256?: string }
    | { kind: 'github'; request: ConfirmGitHubPluginRequest } | { kind: 'remove'; id: string; sha256: string };
  hasUnsavedChanges: boolean; confirmMessage: string;
}) => {
  const { session, action } = input;
  if (action.kind === 'install') {
    if (action.previousSha256) await sessionRequest(session, `/frontend-plugins/${encodeURIComponent(action.pkg.manifest.id)}`,
      { method: 'PUT', body: { package: action.pkg, sha256: action.previousSha256 } });
    else await sessionRequest(session, '/frontend-plugins', { method: 'POST', body: action.pkg });
  } else if (action.kind === 'github') {
    await sessionRequest(session, '/frontend-plugins/github', { method: 'POST', body: action.request, timeoutMs: 35_000 });
  } else await sessionRequest(session, `/frontend-plugins/${encodeURIComponent(action.id)}`, { method: 'DELETE', body: { sha256: action.sha256 } });
  return input;
});
const completed = inActiveSession(changeInstalledPluginFx.done, ({ session }) => session);
const failed = inActiveSession(changeInstalledPluginFx.fail, ({ session }) => session);
sample({ clock: failed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });
export const $pluginOperationPending = changeInstalledPluginFx.pending;
export const $pluginOperationError = createStore<ErrorCode | null>(null)
  .on(failed, (_, { error }) => errorCode(error))
  .reset(pluginFileSelected, githubLookupRequested, pluginInstallRequested, githubInstallRequested, pluginInstallCancelled, pluginRemoveRequested, sessionEnded);
// Let beforeunload inspect the latest draft state after the asynchronous request.
const reloadFx = createEffect(() => { window.location.reload(); });
sample({ clock: pluginFileSelected, source: $activeSession, filter: (session) => session !== null,
  fn: (session, file) => ({ session: session!, file }), target: readPluginFileFx });
sample({ clock: pluginInstallRequested, source: { session: $activeSession, selected: $pluginPackage },
  filter: ({ session, selected }) => Boolean(session && selected),
  fn: ({ session, selected }, { previousSha256, ...options }) => ({ session: session!, action: { kind: 'install' as const, pkg: selected!.pkg, previousSha256 }, ...options }),
  target: changeInstalledPluginFx });
sample({ clock: githubInstallRequested, source: { session: $activeSession, selected: $githubLookup },
  filter: ({ session, selected }) => Boolean(session && selected?.status === 'ready' && selected.preview),
  fn: ({ session, selected }, options) => {
    const { candidate, previous } = (selected as Extract<GitHubLookupState, { status: 'ready' }>).preview!;
    return { session: session!, action: { kind: 'github' as const,
      request: { url: candidate.githubUrl, sha256: candidate.sha256, previousSha256: previous?.sha256 } }, ...options };
  }, target: changeInstalledPluginFx });
sample({ clock: pluginRemoveRequested, source: $activeSession, filter: (session) => session !== null,
  fn: (session, { id, sha256, ...options }) => ({ session: session!, action: { kind: 'remove' as const, id, sha256 }, ...options }),
  target: changeInstalledPluginFx });
sample({ clock: completed, fn: () => undefined, target: reloadFx });
