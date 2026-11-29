import {
  defaultEmbeddingModels, readWorldSearchSettings, type EmbeddingProvider, type WorldSearchConnectionCheck,
  type WorldSearchSettings, type WorldSearchSettingsState,
} from '@kuroko/contracts/worldSearchSettings';
import { combine, createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';

const path = '/settings/embeddings';
export const embeddingsOpened = createEvent();
export const embeddingsProgressRequested = createEvent();
export const embeddingsProviderChanged = createEvent<EmbeddingProvider>();
export const embeddingsChanged = createEvent<Partial<WorldSearchSettings>>();
export const embeddingsSaveRequested = createEvent();
export const embeddingsCheckRequested = createEvent();

const sessions = [sessionEnded, sessionStarted];
const loadFx = createEffect((session: ActiveSession) => sessionRequest<WorldSearchSettingsState>(session, path));
type Action = { kind: 'save' | 'check'; session: ActiveSession; settings: WorldSearchSettings; revision: number };
const actionFx = createEffect(async ({ kind, session, settings, revision }: Action) => kind === 'save'
  ? { kind, data: await sessionRequest<WorldSearchSettingsState>(session, path, { method: 'PUT', body: { ...settings, revision } }) }
  : { kind, data: await sessionRequest<WorldSearchConnectionCheck>(session, `${path}/check`, { method: 'POST', body: settings }) });
const loadDone = inActiveSession(loadFx.done, (session) => session);
const loadFailed = inActiveSession(loadFx.fail, (session) => session);
const actionDone = inActiveSession(actionFx.done, ({ session }) => session);
const actionFailed = inActiveSession(actionFx.fail, ({ session }) => session);
const saved = actionDone.filterMap(({ result }) => result.kind === 'save' ? result.data : undefined);
const checked = actionDone.filterMap(({ result }) => result.kind === 'check' ? result.data : undefined);

export const $embeddingState = createStore<WorldSearchSettingsState | null>(null)
  .on(loadDone, (_, { result }) => result).on(saved, (_, result) => result).reset(...sessions);
const $patch = createStore<Partial<WorldSearchSettings>>({}).on(embeddingsChanged, (patch, change) => ({ ...patch, ...change }))
  .on(embeddingsProviderChanged, (patch, provider) => ({ ...patch, provider, model: defaultEmbeddingModels[provider], keyId: null }))
  .reset(saved, ...sessions);

export const $embeddingDraft = combine($embeddingState, $patch, (state, patch) => state ? { ...state.settings, ...patch } : null);
export const $embeddingDirty = combine($embeddingState, $patch, (state, patch) => Boolean(state &&
  (Object.keys(patch) as (keyof WorldSearchSettings)[]).some((key) => patch[key] !== state.settings[key])));
export const $embeddingBusy = createStore<'save' | 'check' | null>(null)
  .on(actionFx, (_, { kind }) => kind).reset(actionDone, actionFailed, ...sessions);
export const $embeddingError = createStore<ErrorCode | null>(null)
  .on(loadFailed, (_, { error }) => errorCode(error)).on(actionFailed, (_, { error }) => errorCode(error))
  .reset(loadDone, embeddingsOpened, embeddingsChanged, embeddingsProviderChanged, actionFx, ...sessions);
export const $embeddingCheck = createStore<WorldSearchConnectionCheck | null>(null)
  .on(checked, (_, result) => result).reset(embeddingsChanged, embeddingsProviderChanged, actionFx, ...sessions);
export const $embeddingLoading = createStore(false).on(loadFx, () => true).reset(loadDone, loadFailed, ...sessions);

sample({ clock: loadFailed, fn: ({ params, error }) => ({ session: params, error }), target: protectedRequestFailed });
sample({ clock: actionFailed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });
sample({ clock: [embeddingsOpened, embeddingsProgressRequested], source: { session: $activeSession, loading: $embeddingLoading, busy: $embeddingBusy },
  filter: ({ session, loading, busy }) => Boolean(session && !loading && !busy), fn: ({ session }) => session!, target: loadFx });

const actionRequested = sample({ clock: [embeddingsSaveRequested.map(() => 'save' as const), embeddingsCheckRequested.map(() => 'check' as const)],
  source: { session: $activeSession, draft: $embeddingDraft, busy: $embeddingBusy, loading: $embeddingLoading },
  filter: ({ session, draft, busy, loading }) => Boolean(session && draft && !busy && !loading),
  fn: ({ session, draft }, kind) => {
    const settings = readWorldSearchSettings({ ...draft, model: draft!.model.trim() });
    return settings && { kind, session: session!, settings, revision: draft!.revision };
  },
});
sample({ clock: actionRequested.filterMap((action) => action), target: actionFx });
