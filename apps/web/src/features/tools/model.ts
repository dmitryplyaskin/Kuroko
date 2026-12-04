import { attach, combine, createEffect, createEvent, createStore, sample } from 'effector';
import { isAgentToolId, isToolSelection, type AgentToolId, type DisableToolsRequest, type ToolId, type ToolPreset, type ToolsResponse } from '@kuroko/contracts/tools';
import { readPresetName, type PresetAction } from '@kuroko/contracts/presets';
import { inActiveSession, $activeSession, protectedRequestFailed, sessionEnded, sessionStarted, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { ApiError, errorCode, type ErrorCode } from '../../shared/http/api';
import { createPresetControlsModel, requestPresetAction } from '../../platform/presets';
import { importNamedPreset } from '../../platform/presets/importPreset';
import { createFileTransfer } from '../../platform/fileTransfer';
import { downloadTransferFile, fileRecord, importItems, readTransferFile, transferItemLabel } from '../../shared/browser/transferFile';

type Toggle = { id: ToolId; enabled: boolean };
type Change = { kind: 'toggle'; tool: Toggle } | { kind: 'clear' } | { kind: 'subagent'; presetId: string | null }
  | { kind: 'disable'; ids: ToolId[] }
  | { kind: 'temporaryAgentTools'; tools: AgentToolId[] | null } | PresetAction;
type Preferences = {
  status: 'idle' | 'loading' | 'ready' | 'loadError' | 'saving';
  enabled: ToolId[];
  presets: ToolPreset[];
  activePresetId: string | null;
  temporaryAgentTools?: AgentToolId[];
  subagent?: ToolsResponse['subagent'];
  error?: ErrorCode;
};

const path = '/settings/tools';
const presetsPath = `${path}/presets`;
const readToolSettings = (session: ActiveSession) => sessionRequest<ToolsResponse>(session, path);

function createToolPreset(session: ActiveSession, name: string, enabled: ToolId[], apply: boolean) {
  return sessionRequest<ToolsResponse>(session, presetsPath, { method: 'POST', body: { name, enabled, apply } });
}

export const toolTransfer = createFileTransfer({
  async importFile(session, file) {
    const entries = await readTransferFile(file, 'tools');
    let data = await readToolSettings(session);
    const report = await importItems(entries, session.signal, transferItemLabel, async (value) => {
      const { name: rawName, enabled } = fileRecord(value);
      const name = readPresetName(rawName);
      if (!name) throw new ApiError(400, 'preset_name_invalid', 'name');
      if (!isToolSelection(enabled)) throw new ApiError(400, 'invalid_request', 'enabled');
      data = await importNamedPreset(name, data.presets ?? [], session.signal,
        (availableName) => createToolPreset(session, availableName, enabled, false));
    });
    return { report, data };
  },
  async exportFile(session, { name: currentName = 'Tools', id }) {
    const { enabled, presets } = await readToolSettings(session);
    const entries = (presets ?? []).filter((preset) => !id || preset.id === id).map(({ name, enabled }) => ({ name, enabled }));
    if (id && !entries.length) throw new ApiError(404, 'preset_not_found');
    if (!id && !entries.some((preset) => preset.enabled.length === enabled.length && enabled.every((id) => preset.enabled.includes(id)))) {
      const taken = new Set(entries.map(({ name }) => name));
      let name = currentName;
      for (let copy = 2; taken.has(name); copy++) name = `${currentName} (${copy})`;
      entries.push({ name, enabled });
    }
    session.signal.throwIfAborted();
    downloadTransferFile('tools', entries, id ? entries[0]?.name : undefined);
  },
});

const initial: Preferences = { status: 'idle', enabled: [], presets: [], activePresetId: null };
export const toolsInitialized = createEvent();
export const toolManagerOpened = createEvent();
export const toolSettingsRetried = createEvent();
export const toolSettingChanged = createEvent<Toggle>();
export const temporaryAgentToolsChanged = createEvent<AgentToolId[]>();
export const temporaryAgentToolsSaveRequested = createEvent();
export const temporaryAgentToolsResetRequested = createEvent();

const $initialized = createStore(false).on(toolsInitialized, () => true);
export const loadToolSettingsFx = createEffect(readToolSettings);
const saveToolSettingFx = createEffect(({ session, change, enabled, revision }: { session: ActiveSession; change: Change; enabled: ToolId[]; revision?: number }) => {
  switch (change.kind) {
    case 'toggle':
      return sessionRequest<ToolsResponse>(session, `${path}/${encodeURIComponent(change.tool.id)}`,
        { method: 'PUT', body: { enabled: change.tool.enabled } });
    case 'clear':
      return sessionRequest<ToolsResponse>(session, `${path}/enabled`, { method: 'DELETE' });
    case 'disable':
      return sessionRequest<ToolsResponse>(session, `${path}/enabled`, {
        method: 'PATCH', body: { disabled: change.ids } satisfies DisableToolsRequest,
      });
    case 'subagent':
      return sessionRequest<ToolsResponse>(session, `${path}/subagent-connection`, { method: 'PUT', body: { presetId: change.presetId } });
    case 'temporaryAgentTools':
      return sessionRequest<ToolsResponse>(session, `${path}/temporary-agent-tools`, { method: 'PUT', body: { tools: change.tools } });
    case 'create':
      return createToolPreset(session, change.name, enabled, true);
    case 'update':
      return sessionRequest<ToolsResponse>(session, `${presetsPath}/${encodeURIComponent(change.id)}`, { method: 'PUT', body: { enabled, revision } });
    default:
      return requestPresetAction<ToolsResponse>(session, presetsPath, change);
  }
});

const loaded = inActiveSession(loadToolSettingsFx.done, (session) => session);
const saved = inActiveSession(saveToolSettingFx.done, ({ session }) => session);
const loadFailed = inActiveSession(loadToolSettingsFx.fail, (session) => session)
  .map(({ params: session, error }) => ({ session, error }));
const saveFailed = inActiveSession(saveToolSettingFx.fail, ({ session }) => session)
  .map(({ params: { session, change }, error }) => ({ session, change, error }));

const toolSettingsReceived = [loaded, saved].map((event) => event.map(({ result }) => result));
export const $toolSettings = createStore<Preferences>(initial)
  .on(loadToolSettingsFx, (current) => ({ ...current, status: 'loading', error: undefined }))
  .on(saveToolSettingFx, (current) => ({ ...current, status: 'saving', error: undefined }))
  .on([...toolSettingsReceived, toolTransfer.imported.map(({ data }) => data)], (_, result) => ({
    status: 'ready', enabled: result.enabled, presets: result.presets ?? [], activePresetId: result.activePresetId ?? null,
    subagent: result.subagent, temporaryAgentTools: result.temporaryAgentTools,
  }))
  .on(loadFailed, (current, { error }) => ({ ...current, status: 'loadError', error: errorCode(error) }))
  .on(saveFailed, (current, { change, error }) => ({
    ...current, status: 'ready', error: change.kind === 'toggle' || change.kind === 'clear' || change.kind === 'disable' ||
      change.kind === 'subagent' || change.kind === 'temporaryAgentTools'
      ? errorCode(error) : undefined,
  }))
  .reset(sessionEnded);

export const toolSettingsChangeFx = attach({
  source: { session: $activeSession, settings: $toolSettings, transfer: toolTransfer.$state },
  async effect({ session, settings, transfer }, change: Change) {
    if (!session || settings.status !== 'ready' || transfer.pending) return;
    if (change.kind === 'toggle' && settings.enabled.includes(change.tool.id) === change.tool.enabled) return;
    if (change.kind === 'clear' && settings.enabled.length === 0) return;
    const revision = change.kind === 'update' ? settings.presets.find(({ id }) => id === change.id)?.revision : undefined;
    if (change.kind === 'update' && revision === undefined) throw new ApiError(409, 'preset_conflict');
    const result = await saveToolSettingFx({ session, change, enabled: settings.enabled, revision });
    if (!session.signal.aborted) return result;
  },
});

export const toolPresetControls = createPresetControlsModel(toolSettingsChangeFx);

const temporaryToolsSaved = saved.filter({ fn: ({ params }) => params.change.kind === 'temporaryAgentTools' });
const temporaryDraftDiscarded = sample({
  clock: temporaryAgentToolsResetRequested,
  filter: $toolSettings.map(({ temporaryAgentTools, status }) => status === 'ready' && temporaryAgentTools === undefined),
});
const draftChanged = sample({
  clock: temporaryAgentToolsChanged,
  filter: $toolSettings.map(({ status }) => status === 'ready'),
});
const $temporaryAgentToolsDraft = createStore<AgentToolId[] | null>(null)
  .on(draftChanged, (_, draft) => draft)
  .reset(temporaryDraftDiscarded, temporaryToolsSaved, sessionEnded);

export const $temporaryAgentToolsSelection = combine($toolSettings, $temporaryAgentToolsDraft, (settings, draft) => {
  const configured = settings.temporaryAgentTools;
  const applied = configured ?? settings.enabled.filter(isAgentToolId);
  const dirty = draft !== null && (!configured || draft.length !== applied.length || draft.some((id) => !applied.includes(id)));
  return { selection: draft ?? applied, dirty, configured: configured !== undefined };
});
export const $temporaryAgentToolsDirty = $temporaryAgentToolsSelection.map(({ dirty }) => dirty);
export const $subagentSetupNeeded = $toolSettings.map(({ status, enabled, subagent }) =>
  status === 'ready' && (!enabled.includes('subagent') || !subagent?.presetId));
export const $toolSettingsLoadFailed = $toolSettings.map(({ status }) => status === 'loadError');

sample({
  clock: temporaryAgentToolsSaveRequested,
  source: $temporaryAgentToolsSelection,
  filter: ({ dirty }) => dirty,
  fn: ({ selection }): Change => ({ kind: 'temporaryAgentTools', tools: selection }),
  target: toolSettingsChangeFx,
});
sample({
  clock: temporaryAgentToolsResetRequested,
  filter: $toolSettings.map(({ temporaryAgentTools }) => temporaryAgentTools !== undefined),
  fn: (): Change => ({ kind: 'temporaryAgentTools', tools: null }),
  target: toolSettingsChangeFx,
});

export const $enabledTools = $toolSettings.map(({ enabled }) => enabled);
export const $toolSettingsReady = $toolSettings.map(({ status }) => status === 'ready');

sample({ clock: sessionStarted, filter: $initialized, target: loadToolSettingsFx });
sample({
  clock: toolManagerOpened,
  source: { session: $activeSession, settings: $toolSettings, transfer: toolTransfer.$state },
  filter: ({ session, settings, transfer }) => session !== null && settings.status === 'ready' && !transfer.pending,
  fn: ({ session }) => session!,
  target: loadToolSettingsFx,
});
sample({
  clock: toolSettingsRetried,
  source: { session: $activeSession, settings: $toolSettings },
  filter: ({ session, settings }) => session !== null && settings.status === 'loadError',
  fn: ({ session }) => session!,
  target: loadToolSettingsFx,
});
sample({
  clock: toolSettingChanged,
  fn: (tool): Change => ({ kind: 'toggle', tool }),
  target: toolSettingsChangeFx,
});
sample({ clock: [loadFailed, saveFailed], target: protectedRequestFailed });
