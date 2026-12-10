import { attach, combine, createEffect, createEvent, createStore, sample, type StoreValue } from 'effector';
import {
  customKeyOriginIssue, isApiKey, readConnectionName, readCustomApiOrigin,
  type ConfirmProviderKeyOrigin, type ConnectionState, type CreateProviderKey, type Provider, type ProviderKey,
  type SaveConnectionPreset, type UpdateConnectionPreset,
} from '@kuroko/contracts/connectionSettings';
import { openRouterReasoningFields, providerSamplingFields } from '@kuroko/contracts/generationSettings';
import { readPresetName, type PresetAction, type PresetManagementAction } from '@kuroko/contracts/presets';
import { abortFx } from '../../shared/async/abort';
import { ApiError, errorCode, type ErrorCode } from '../../shared/http/api';
import { createPresetControlsModel } from '../../platform/presets';
import { inActiveSession, $activeSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { connectionApi } from './connectionApi';
import { connectionFieldIssues, createDraft, draftGenerationCapabilities, validateDraft, type ConnectionDraft } from './connectionDraft';
import { $modelCatalog, $openRouterEndpoints, catalogInvalidated, catalogRequested, endpointsInvalidated, endpointsRequested } from './modelCatalog';

type Page = { session: ActiveSession; controller: AbortController };
type LoadState = { status: 'loading' } | { status: 'error'; code: ErrorCode } | { status: 'ready'; data: ConnectionState };
type KeySubmission = { status: 'idle' | 'added' | 'removed' | 'confirmed' } | { status: 'error'; code: ErrorCode };
type KeyAction = { kind: 'deleteKey'; id: string }
  | { kind: 'addKey'; name: FormDataEntryValue | null; apiKey: FormDataEntryValue | null; origin?: FormDataEntryValue | null }
  | { kind: 'confirmKeyOrigin'; id: string; origin: FormDataEntryValue | null; currentPassword: FormDataEntryValue | null };
type Mutation = ({ kind: 'savePreset' } & ({
  id?: never; preset: SaveConnectionPreset;
} | {
  id: string; preset: UpdateConnectionPreset;
}))
  | { kind: 'managePreset'; action: PresetManagementAction }
  | { kind: 'addKey'; provider: Provider; presetId: string; key: CreateProviderKey }
  | { kind: 'confirmKeyOrigin'; id: string; confirmation: ConfirmProviderKeyOrigin }
  | { kind: 'deleteKey'; provider: Provider; id: string };
type MutationRequest = { page: Page; mutation: Mutation; editorVersion: number; draftSnapshot?: ConnectionDraft | null };

export const connectionOpened = createEvent();
export const connectionClosed = createEvent();
export const connectionTabClosed = createEvent();
export const connectionRetryRequested = createEvent();
export const connectionDraftChanged = createEvent<Partial<ConnectionDraft>>();
export const connectionProviderChanged = createEvent<Provider>();
export const connectionActionRequested = createEvent<KeyAction>();
export const connectionModelsRequested = createEvent();
export const connectionEndpointsRequested = createEvent();
export const keyManagerOpened = createEvent();
export const keyManagerClosed = createEvent();
export const keyDeleteOpened = createEvent<ProviderKey>();
export const keyDeleteClosed = createEvent();
export const keyOriginOpened = createEvent<ProviderKey>();
export const keyOriginClosed = createEvent();
export const keyErrorCleared = createEvent();

const $page = createStore<Page | null>(null);
const pageActivated = sample({
  clock: connectionOpened,
  source: { session: $activeSession, page: $page },
  filter: ({ session, page }) => session !== null && page === null,
  fn: ({ session }): Page => ({ session: session!, controller: new AbortController() }),
});
$page.on(pageActivated, (_, page) => page);
const pageDeactivated = sample({
  clock: [connectionClosed, sessionEnded],
  source: $page,
  filter: (page): page is Page => page !== null,
});
$page.reset(pageDeactivated);
sample({ clock: pageDeactivated, fn: (page) => page.controller, target: abortFx });
const editorReset = sample({ clock: [connectionTabClosed, pageDeactivated], fn: () => undefined });
const $editorVersion = createStore(0).on(editorReset, (version) => version + 1);

export const loadConnectionFx = createEffect(({ session, controller }: Page) =>
  connectionApi.load(session, controller.signal));

export const mutateConnectionFx = createEffect(async ({ page, mutation }: MutationRequest) => {
  const { session } = page;
  switch (mutation.kind) {
    case 'savePreset':
      return { kind: mutation.kind, state: mutation.id !== undefined
        ? await connectionApi.updatePreset(session, mutation.id, mutation.preset)
        : await connectionApi.createPreset(session, mutation.preset) };
    case 'managePreset':
      return { kind: mutation.kind, action: mutation.action, state: await connectionApi.managePreset(session, mutation.action) };
    case 'addKey':
      return {
        kind: mutation.kind, presetId: mutation.presetId,
        key: await connectionApi.addKey(session, mutation.provider, mutation.key),
      };
    case 'confirmKeyOrigin':
      return { kind: mutation.kind, state: await connectionApi.confirmKeyOrigin(session, mutation.id, mutation.confirmation) };
    case 'deleteKey':
      return { kind: mutation.kind, state: await connectionApi.deleteKey(session, mutation.provider, mutation.id) };
  }
});

type PendingMutation = { page: Page; kind: Mutation['kind'] };
const isKeyMutation = (kind?: Mutation['kind']) => kind === 'addKey' || kind === 'deleteKey' || kind === 'confirmKeyOrigin';
const $mutation = createStore<PendingMutation | null>(null)
  .on(mutateConnectionFx, (_, { page, mutation }) => ({ page, kind: mutation.kind }))
  .on(mutateConnectionFx.finally, (current, { params }) => current?.page === params.page ? null : current)
  .reset(sessionEnded);
export const $presetPending = $mutation.map((mutation) => mutation?.kind === 'savePreset' || mutation?.kind === 'managePreset');
export const $keyPending = $mutation.map((mutation) => isKeyMutation(mutation?.kind));

const connectionLoadDone = inActiveSession(loadConnectionFx.done, ({ session }) => session);
const connectionLoadFailed = inActiveSession(loadConnectionFx.fail, ({ session }) => session);
const connectionMutationDone = inActiveSession(mutateConnectionFx.done, ({ page }) => page.session);
const connectionMutationFailed = inActiveSession(mutateConnectionFx.fail, ({ page }) => page.session);

const loadDone = sample({
  clock: connectionLoadDone,
  source: $page,
  filter: (page, { params }) => page === params,
  fn: (_, { result }) => result,
});
const loadFailed = sample({
  clock: connectionLoadFailed,
  source: $page,
  filter: (page, { params }) => page === params,
  fn: (_, { params, error }) => ({ session: params.session, error }),
});
const mutationApplied = sample({
  clock: connectionMutationDone,
  source: { page: $page, editorVersion: $editorVersion },
  filter: ({ page }, { params }) => page === params.page,
  fn: ({ editorVersion }, { params, result }) => ({ result, editorCurrent: editorVersion === params.editorVersion }),
});
const mutationDone = mutationApplied.map(({ result }) => result);
const editorMutationDone = mutationApplied.filterMap(({ result, editorCurrent }) => editorCurrent ? result : undefined);
const mutationFailed = sample({
  clock: connectionMutationFailed,
  source: { page: $page, editorVersion: $editorVersion },
  filter: ({ page, editorVersion }, { params }) => page === params.page && editorVersion === params.editorVersion,
  fn: (_, { params, error }) => ({ kind: params.mutation.kind, code: errorCode(error) }),
});

export const $connectionLoad = createStore<LoadState>({ status: 'loading' })
  .on(loadConnectionFx, () => ({ status: 'loading' }))
  .on(loadDone, (_, data) => ({ status: 'ready', data }))
  .on(loadFailed, (_, { error }) => ({ status: 'error', code: errorCode(error) }))
  .on(mutationDone, (load, result) => {
    if (result.kind !== 'addKey') return { status: 'ready', data: result.state };
    if (load.status === 'ready') return { status: 'ready', data: { ...load.data, keys: [...load.data.keys, result.key] } };
    return load;
  })
  .reset(pageDeactivated);

sample({
  clock: pageActivated,
  filter: $mutation.map((mutation) => mutation === null),
  target: loadConnectionFx,
});
sample({
  clock: connectionRetryRequested,
  source: { page: $page, load: $connectionLoad },
  filter: ({ page, load }) => page !== null && load.status === 'error',
  fn: ({ page }) => page!,
  target: loadConnectionFx,
});

// A write can finish after leaving settings. On re-entry, load only after it settles.
sample({
  clock: mutateConnectionFx.finally,
  source: $page,
  filter: (page, { params }) => page !== null && page !== params.page && page.session === params.page.session,
  fn: (page) => page!,
  target: loadConnectionFx,
});
sample({ clock: loadFailed, target: protectedRequestFailed });
sample({
  clock: connectionMutationFailed,
  fn: ({ params, error }) => ({ session: params.page.session, error }),
  target: protectedRequestFailed,
});

const $data = $connectionLoad.map((load) => load.status === 'ready' ? load.data : null);
const $presetId = $data.map((data) => data?.activePresetId ?? '');
const $activePreset = $data.map((data) => data?.presets.find((preset) => preset.id === data.activePresetId) ?? null);
const $editedDraft = createStore<ConnectionDraft | null>(null).reset(sessionEnded);
const $draftBaseline = createStore<ConnectionDraft | null>(null).reset(sessionEnded);
const $draft = combine($editedDraft, $activePreset, (edited, preset) => edited ?? createDraft(preset ?? undefined));
const $providerKeys = combine($data, $draft, (data, draft) => data?.keys.filter(({ provider }) => provider === draft.provider) ?? []);
const $keyId = combine($draft, $providerKeys, (draft, keys) => keys.some(({ id }) => id === draft.keyId) ? draft.keyId : '');
const $keyOriginIssue = combine($draft, $providerKeys, $keyId, (draft, keys, keyId) =>
  draft.provider === 'custom' && keyId ? customKeyOriginIssue(keys.find(({ id }) => id === keyId)?.origin, draft.baseUrl) ?? null : null);

export const $connectionSelection = combine({
  presetId: $presetId, activePreset: $activePreset, draft: $draft,
  providerKeys: $providerKeys, keyId: $keyId, keyOriginIssue: $keyOriginIssue,
});

const providerChanged = sample({
  clock: connectionProviderChanged,
  source: $draft,
  filter: (draft, provider) => provider !== draft.provider,
  fn: (draft, provider): Partial<ConnectionDraft> => ({
    ...createDraft(), base: draft.base, provider, contextTokens: draft.contextTokens, responseTokens: draft.responseTokens,
    temperature: draft.temperature, topP: draft.topP,
    topK: providerSamplingFields(provider).includes('topK') ? draft.topK : '',
  }),
});

const draftChanged = sample({
  clock: [connectionDraftChanged, providerChanged],
  source: $draft,
  fn: (draft, change) => {
    const next = { ...draft, ...change };
    const providerChanged = draft.provider !== next.provider;
    const modelChanged = draft.model.trim() !== next.model.trim();
    const keyChanged = draft.keyId !== next.keyId;
    if (providerChanged || modelChanged) next.openrouterProvider = '';
    if (next.provider === 'openrouter') {
      const reasoningField = openRouterReasoningFields.find((field) => change[field] !== undefined && change[field] !== '');
      if (reasoningField) {
        for (const field of openRouterReasoningFields) if (field !== reasoningField) next[field] = '';
      }
    }
    return {
      draft: next, baseline: draft,
      resetCatalog: keyChanged || providerChanged || draft.baseUrl.trim() !== next.baseUrl.trim(),
      resetEndpoints: keyChanged || providerChanged || modelChanged,
    };
  },
});

const keyAppliedToDraft = sample({
  clock: editorMutationDone,
  source: $connectionSelection,
  filter: ({ presetId, draft }, result) => result.kind === 'addKey' && result.presetId === presetId && result.key.provider === draft.provider &&
    (draft.provider !== 'custom' || !customKeyOriginIssue(result.key.origin, draft.baseUrl)),
  fn: ({ draft }, result) => ({ baseline: draft, draft: { ...draft, keyId: result.kind === 'addKey' ? result.key.id : draft.keyId } }),
});

const presetAppliedOrDeleted = mutationDone.filter({
  fn: (result) => result.kind === 'managePreset'
    && (result.action.kind === 'apply' || result.action.kind === 'delete'),
});

const draftSaved = mutationDone.filter({ fn: (result) => result.kind === 'savePreset' });
export const connectionValidationRequested = createEvent();
export const $connectionValidation = combine($draft, $modelCatalog, $openRouterEndpoints,
  createStore(false).on(connectionValidationRequested, () => true)
    .reset(editorReset, presetAppliedOrDeleted, providerChanged, draftSaved),
  (draft, catalog, endpoints, attempted) => {
    const model = catalog.status === 'ready' ? catalog.models.find(({ id }) => id === draft.model.trim()) : undefined;
    const endpoint = endpoints.status === 'ready' ? endpoints.endpoints.find(({ tag }) => tag === draft.openrouterProvider) : undefined;
    const generation = draftGenerationCapabilities(draft, model, endpoint);
    return { attempted, generation, model, endpoint, issues: connectionFieldIssues(draft, generation) };
  });
const hiddenDraftSaved = sample({
  clock: connectionMutationDone,
  source: { page: $page, draft: $editedDraft },
  filter: ({ page, draft }, { params, result }) => page !== params.page && draft !== null && draft === params.draftSnapshot &&
    (result.kind === 'savePreset' || result.kind === 'managePreset' && (result.action.kind === 'apply' || result.action.kind === 'delete')),
});
$draftBaseline.on([draftChanged, keyAppliedToDraft], (baseline, change) => baseline ?? change.baseline)
  .reset(presetAppliedOrDeleted, draftSaved, hiddenDraftSaved);
export const $connectionDirty = combine($editedDraft, $draftBaseline, (draft, baseline) =>
  draft !== null && baseline !== null && JSON.stringify(draft) !== JSON.stringify(baseline));

$editedDraft
  .on([draftChanged, keyAppliedToDraft], (_, { draft }) => draft)
  .reset(presetAppliedOrDeleted, draftSaved, hiddenDraftSaved);

sample({ clock: [presetAppliedOrDeleted, editorReset], target: [catalogInvalidated, endpointsInvalidated] });
sample({ clock: draftChanged, filter: ({ resetCatalog }) => resetCatalog, target: catalogInvalidated });
sample({ clock: draftChanged, filter: ({ resetEndpoints }) => resetEndpoints, target: endpointsInvalidated });
sample({
  clock: editorMutationDone,
  filter: (result) => isKeyMutation(result.kind),
  target: [catalogInvalidated, endpointsInvalidated],
});

const $actionContext = combine({
  selection: $connectionSelection, page: $page, pending: $mutation, load: $connectionLoad,
  catalog: $modelCatalog, endpoints: $openRouterEndpoints, validation: $connectionValidation, editorVersion: $editorVersion,
});

export const connectionPresetChangeFx = attach({
  source: $actionContext,
  async effect({ selection, page, pending, load, catalog, endpoints, validation, editorVersion }, action: PresetAction) {
    if (!page || pending || load.status !== 'ready') return false;
    let mutation: Mutation;
    if (action.kind === 'create' || action.kind === 'update') {
      if (catalog.status === 'loading' || endpoints.status === 'loading') return false;
      if (selection.keyOriginIssue) throw new ApiError(422, selection.keyOriginIssue);
      const { draft, keyId } = selection;
      const result = validateDraft(draft, keyId, validation.model, validation.endpoint);
      if ('code' in result) throw new ApiError(400, result.code);
      if (action.kind === 'create') {
        const name = readPresetName(action.name);
        if (!name) throw new ApiError(400, 'preset_name_invalid');
        mutation = { kind: 'savePreset', preset: { ...result.preset, name } };
      } else {
        if (draft.base?.id !== action.id) throw new ApiError(409, 'preset_conflict');
        mutation = { kind: 'savePreset', id: action.id, preset: { ...result.preset, revision: draft.base.revision } };
      }
    } else {
      mutation = { kind: 'managePreset', action };
    }
    await mutateConnectionFx({ page, mutation, editorVersion, draftSnapshot: selection.draft });
    return !page.controller.signal.aborted;
  },
});

export const connectionPresetControls = createPresetControlsModel(connectionPresetChangeFx, connectionClosed);

sample({
  clock: connectionModelsRequested,
  source: $actionContext,
  filter: ({ page, pending, load, selection }) => page !== null && !pending && load.status === 'ready' && !selection.keyOriginIssue,
  fn: ({ page, selection: { draft, keyId } }) => ({
    session: page!.session, provider: draft.provider, keyId, baseUrl: draft.provider === 'custom' ? draft.baseUrl.trim() : undefined,
  }),
  target: catalogRequested,
});
sample({
  clock: connectionEndpointsRequested,
  source: $actionContext,
  filter: ({ page, pending, load, selection }) => page !== null && !pending && load.status === 'ready' && selection.draft.provider === 'openrouter',
  fn: ({ page, selection: { draft, keyId } }) => ({ session: page!.session, model: draft.model.trim(), keyId }),
  target: endpointsRequested,
});

type PreparedAction = { mutation: Mutation } | { code: ErrorCode };
function prepareAction({ draft, presetId }: StoreValue<typeof $connectionSelection>, action: KeyAction): PreparedAction {
  switch (action.kind) {
    case 'addKey': {
      const name = readConnectionName(action.name);
      const apiKey = typeof action.apiKey === 'string' ? action.apiKey.trim() : '';
      if (!name || !isApiKey(apiKey) || name.includes(apiKey)) {
        return { code: 'provider_key_invalid' };
      }
      const origin = draft.provider === 'custom' ? readCustomApiOrigin(action.origin) : undefined;
      if (draft.provider === 'custom' && !origin) return { code: 'custom_api_url_invalid' };
      return { mutation: { kind: action.kind, provider: draft.provider, presetId, key: { name, apiKey, origin } } };
    }
    case 'confirmKeyOrigin': {
      const origin = readCustomApiOrigin(action.origin);
      const { currentPassword } = action;
      if (!origin) return { code: 'custom_api_url_invalid' };
      if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > 128) {
        return { code: 'current_password_invalid' };
      }
      return { mutation: { kind: action.kind, id: action.id, confirmation: { origin, currentPassword } } };
    }
    case 'deleteKey':
      return { mutation: { kind: action.kind, provider: draft.provider, id: action.id } };
  }
}

const actionPrepared = sample({
  clock: connectionActionRequested,
  source: $actionContext,
  filter: ({ page, pending, load, selection }, action) => {
    if (!page || pending || load.status !== 'ready') return false;
    if (action.kind === 'deleteKey') return selection.providerKeys.some(({ id }) => id === action.id);
    if (action.kind === 'confirmKeyOrigin') return selection.draft.provider === 'custom' &&
      selection.providerKeys.some(({ id, origin }) => id === action.id && !origin);
    return true;
  },
  fn: ({ page, selection, editorVersion }, action) => ({ page: page!, editorVersion, result: prepareAction(selection, action) }),
});
const invalidAction = actionPrepared.filterMap(({ result }) => 'mutation' in result ? undefined : result);
const preparedMutation = actionPrepared.filterMap(({ page, editorVersion, result }): MutationRequest | undefined =>
  'mutation' in result ? { page, editorVersion, mutation: result.mutation } : undefined);
sample({ clock: preparedMutation, target: mutateConnectionFx });

export const $keySubmission = createStore<KeySubmission>({ status: 'idle' })
  .on(invalidAction, (_, { code }) => ({ status: 'error', code }))
  .on(editorMutationDone, (current, result) => {
    if (result.kind === 'addKey') return { status: 'added' };
    if (result.kind === 'deleteKey') return { status: 'removed' };
    if (result.kind === 'confirmKeyOrigin') return { status: 'confirmed' };
    return current;
  })
  .on(mutationFailed, (current, { kind, code }) => isKeyMutation(kind)
    ? { status: 'error', code } : current)
  .on(mutateConnectionFx, (current, { mutation }) => isKeyMutation(mutation.kind)
    ? { status: 'idle' } : current)
  .on(keyErrorCleared, (current) => current.status === 'error' ? { status: 'idle' } : current)
  .reset(keyManagerOpened, keyDeleteOpened, keyOriginOpened, editorReset);

export const $keyManagerOpen = createStore(false)
  .on(keyManagerOpened, () => true)
  .on(editorMutationDone, (open, result) => result.kind === 'addKey' ? false : open)
  .reset(keyManagerClosed, editorReset);

export const $keyBeingDeleted = createStore<ProviderKey | null>(null)
  .on(keyDeleteOpened, (_, key) => key)
  .on(mutationDone, (key, result) => result.kind === 'deleteKey' ? null : key)
  .reset(keyManagerOpened, keyManagerClosed, keyDeleteClosed, editorReset);

export const $keyBeingConfirmed = createStore<ProviderKey | null>(null)
  .on(keyOriginOpened, (_, key) => key)
  .on(editorMutationDone, (key, result) => result.kind === 'confirmKeyOrigin' ? null : key)
  .reset(keyManagerOpened, keyManagerClosed, keyOriginClosed, editorReset);
