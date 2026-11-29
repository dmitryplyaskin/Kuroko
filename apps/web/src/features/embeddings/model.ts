import type { PresetAction } from '@kuroko/contracts/presets';
import {
  defaultEmbeddingModels, defaultWorldSearchSettings, readWorldSearchSettings, type EmbeddingProvider, type SaveWorldSearchPreset,
  type WorldSearchConnectionCheck, type WorldSearchPreset, type WorldSearchSettings, type WorldSearchSettingsState,
} from '@kuroko/contracts/worldSearchSettings';
import { attach, combine, createEffect, createEvent, createStore, sample } from 'effector';
import { createPresetControlsModel, requestPresetAction } from '../../platform/presets';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { ApiError, errorCode, type ErrorCode } from '../../shared/http/api';

const path = '/settings/embeddings';
const presetsPath = `${path}/presets`;
export const embeddingsOpened = createEvent();
export const embeddingsClosed = createEvent();
export const embeddingsProviderChanged = createEvent<EmbeddingProvider>();
export const embeddingsChanged = createEvent<Partial<WorldSearchSettings>>();
export const embeddingsCheckRequested = createEvent();

const sessions = [sessionEnded, sessionStarted];
type LoadRequest = { session: ActiveSession };
const loadFx = createEffect(({ session }: LoadRequest) =>
  sessionRequest<WorldSearchSettingsState>(session, path));
const checkFx = createEffect(({ session, settings }: { session: ActiveSession; settings: WorldSearchSettings }) =>
  sessionRequest<WorldSearchConnectionCheck>(session, `${path}/check`, { method: 'POST', body: settings }));
type PresetRequest = { session: ActiveSession; action: PresetAction; base: WorldSearchPreset | null; save?: SaveWorldSearchPreset };
const presetFx = createEffect(({ session, action, save }: PresetRequest) => {
  if (action.kind === 'create') return sessionRequest<WorldSearchSettingsState>(session, presetsPath, { method: 'POST', body: save });
  if (action.kind === 'update') return sessionRequest<WorldSearchSettingsState>(session, `${presetsPath}/${encodeURIComponent(action.id)}`, {
    method: 'PUT', body: save,
  });
  return requestPresetAction<WorldSearchSettingsState>(session, presetsPath, action);
});

const $loadRequest = createStore<LoadRequest | null>(null).on(loadFx, (_, params) => params).reset(...sessions);
const loadDone = sample({ clock: inActiveSession(loadFx.done, ({ session }) => session), source: $loadRequest,
  filter: (request, { params }) => request === params, fn: (_, result) => result });
const loadFailed = sample({ clock: inActiveSession(loadFx.fail, ({ session }) => session), source: $loadRequest,
  filter: (request, { params }) => request === params, fn: (_, result) => result });
$loadRequest.reset(loadDone, loadFailed);
const checkDone = inActiveSession(checkFx.done, ({ session }) => session);
const checkFailed = inActiveSession(checkFx.fail, ({ session }) => session);
const presetDone = inActiveSession(presetFx.done, ({ session }) => session);
const presetFailed = inActiveSession(presetFx.fail, ({ session }) => session);

function currentPreset(state: WorldSearchSettingsState | null) {
  return state?.presets.find(({ id }) => id === state.activePresetId);
}

export const $embeddingState = createStore<WorldSearchSettingsState | null>(null)
  .on(loadDone, (_, { result }) => result)
  .on(presetDone, (_, { result }) => result).reset(...sessions);
export const $activeEmbeddingPreset = $embeddingState.map((state) => currentPreset(state) ?? null);
const presetChanged = presetDone.filter({ fn: ({ params: { action, base }, result }) =>
  (action.kind !== 'rename' && action.kind !== 'copy') ||
  result.activePresetId !== (base?.id ?? null) || currentPreset(result)?.revision !== base?.revision });
const $patch = createStore<Partial<WorldSearchSettings>>({}).on(embeddingsChanged, (patch, change) => ({ ...patch, ...change }))
  .on(embeddingsProviderChanged, (patch, provider) => ({ ...patch, provider, model: defaultEmbeddingModels[provider], keyId: null }))
  .reset(presetChanged, embeddingsClosed, ...sessions);

export const $embeddingDraft = combine($activeEmbeddingPreset, $patch, (preset, patch) => ({ ...(preset ?? defaultWorldSearchSettings), ...patch }));
const $validSettings = $embeddingDraft.map((draft) => readWorldSearchSettings({ ...draft, model: draft.model.trim() }) ?? null);
const $hasConnection = combine($embeddingState, $validSettings, (state, settings) => Boolean(settings &&
  (settings.provider === 'ollama' || state?.keys.some(({ id }) => id === settings.keyId))));
export const $embeddingCanVerify = $hasConnection;
export const $embeddingCanSave = combine($validSettings, $hasConnection, (settings, hasConnection) =>
  Boolean(settings && (hasConnection || (!settings.enabled && !settings.keyId))));
export const $embeddingBusy = createStore<'preset' | 'check' | null>(null)
  .on(presetFx, () => 'preset').on(checkFx, () => 'check')
  .reset(presetDone, presetFailed, checkDone, checkFailed, ...sessions);
export const $embeddingError = createStore<ErrorCode | null>(null)
  .on(loadFailed, (_, { error }) => errorCode(error))
  .on(checkFailed, (_, { error }) => errorCode(error))
  .reset(loadDone, embeddingsOpened, embeddingsChanged, embeddingsProviderChanged,
    checkFx, presetFx, ...sessions);
export const $embeddingCheck = createStore<WorldSearchConnectionCheck | null>(null)
  .on(checkDone, (_, { result }) => result).reset(embeddingsOpened, embeddingsChanged, embeddingsProviderChanged, checkFx, presetChanged, ...sessions);
export const $embeddingLoading = $loadRequest.map((request) => request !== null);

sample({ clock: [loadFailed, checkFailed, presetFailed].map((event) => event.map(({ params, error }) => ({ session: params.session, error }))),
  target: protectedRequestFailed });
sample({ clock: embeddingsOpened, source: $activeSession, filter: (session) => session !== null,
  fn: (session) => ({ session: session! }), target: loadFx });

sample({ clock: embeddingsCheckRequested, source: { session: $activeSession, settings: $validSettings, hasConnection: $hasConnection,
  busy: $embeddingBusy, loading: $embeddingLoading },
  filter: ({ session, settings, hasConnection, busy, loading }) => Boolean(session && settings && hasConnection && !busy && !loading),
  fn: ({ session, settings }) => ({ session: session!, settings: settings! }), target: checkFx });

const changePreset = attach({
  source: { session: $activeSession, active: $activeEmbeddingPreset, settings: $validSettings, canSave: $embeddingCanSave,
    busy: $embeddingBusy, loading: $embeddingLoading },
  async effect({ session, active, settings, canSave, busy, loading }, action: PresetAction) {
    if (!session || busy || loading) return false;
    let save: SaveWorldSearchPreset | undefined;
    if (action.kind === 'create' || action.kind === 'update') {
      if (!canSave || !settings) throw new ApiError(400, 'world_search_settings_invalid');
      if (action.kind === 'create') save = { ...settings, name: action.name };
      else {
        if (active?.id !== action.id) throw new ApiError(409, 'preset_conflict');
        save = { ...settings, revision: active.revision };
      }
    }
    await presetFx({ session, action, base: active, save });
    return true;
  },
});

export const embeddingPresetControls = createPresetControlsModel(changePreset, embeddingsClosed);
