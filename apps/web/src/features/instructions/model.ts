import { isWorldBinding, readInstructionText, type CreateInstructionPreset, type InstructionDraft, type InstructionSettings } from '@kuroko/contracts/instructions';
import { readPresetName, type PresetAction } from '@kuroko/contracts/presets';
import { attach, createEffect, createEvent, createStore, sample } from 'effector';
import { createPresetControlsModel, requestPresetAction } from '../../platform/presets';
import { importNamedPreset } from '../../platform/presets/importPreset';
import { createFileTransfer, importWithWorld } from '../../platform/fileTransfer';
import { inActiveSession, $activeSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { ApiError, errorCode, type ErrorCode } from '../../shared/http/api';
import { downloadTransferFile, fileRecord, importItems, readTransferFile, transferItemLabel } from '../../shared/browser/transferFile';

type Change = PresetAction | { kind: 'clear' };
type Draft = InstructionDraft & { worldTitle?: string; revision?: number; baseId?: string };
type Editor = { status: 'ready' | 'saving'; data: InstructionSettings; draft: Draft; error?: ErrorCode };
type View = Editor | { status: 'idle' | 'loading' } | { status: 'error'; code: ErrorCode };

const path = '/settings/instructions';
const presetsPath = `${path}/presets`;
export const instructionsOpened = createEvent();
export const instructionDraftChanged = createEvent<Partial<Draft>>();

export function requestInstructionSettings(session: ActiveSession, signal?: AbortSignal) {
  return sessionRequest<InstructionSettings>(session, path, { signal });
}

function createInstruction(session: ActiveSession, input: CreateInstructionPreset) {
  return sessionRequest<InstructionSettings>(session, presetsPath, { method: 'POST', body: input });
}

export const instructionTransfer = createFileTransfer({
  async importFile(session, file) {
    const entries = await readTransferFile(file, 'instructions');
    let data = await requestInstructionSettings(session);
    const report = await importItems(entries, session.signal, transferItemLabel, async (value) => {
      const input = fileRecord(value);
      const name = readPresetName(input.name);
      if (!name) throw new ApiError(400, 'preset_name_invalid', 'name');
      const text = readInstructionText(input.text);
      if (!text || !isWorldBinding(input.worldId)) throw new ApiError(400, 'instruction_text_invalid', 'text');
      const result = await importWithWorld(input.worldId, (worldId) => importNamedPreset(name, data.presets, session.signal,
        (availableName) => createInstruction(session, { name: availableName, text, worldId, apply: false })));
      data = result.data;
      return result.warning;
    });
    return { report, data };
  },
  async exportFile(session, { id }) {
    const { presets } = await requestInstructionSettings(session);
    const entries = id ? presets.filter((preset) => preset.id === id) : presets;
    if (id && !entries.length) throw new ApiError(404, 'preset_not_found');
    session.signal.throwIfAborted();
    downloadTransferFile('instructions', entries.map(({ name, text, worldId }) => ({ name, text, worldId })), id ? entries[0]?.name : undefined);
  },
});

const loadFx = createEffect((session: ActiveSession) => requestInstructionSettings(session));
const saveFx = createEffect(({ session, change, draft, revision }: { session: ActiveSession; change: Change; draft?: InstructionDraft; revision?: number }) => {
  switch (change.kind) {
    case 'create':
      return createInstruction(session, { name: change.name, ...draft! });
    case 'update':
      return sessionRequest<InstructionSettings>(session, `${presetsPath}/${encodeURIComponent(change.id)}`, { method: 'PUT', body: { ...draft, revision } });
    case 'clear':
      return sessionRequest<InstructionSettings>(session, `${path}/active`, { method: 'DELETE' });
    default:
      return requestPresetAction<InstructionSettings>(session, presetsPath, change);
  }
});

function activeDraft({ activePresetId, presets }: InstructionSettings): Draft {
  const active = presets.find(({ id }) => id === activePresetId);
  return {
    text: active?.text ?? '', worldId: active?.worldId, worldTitle: active?.worldTitle,
    revision: active?.revision, baseId: active?.id,
  };
}

const loaded = inActiveSession(loadFx.done, (session) => session);
const loadFailed = inActiveSession(loadFx.fail, (session) => session)
  .map(({ params: session, error }) => ({ session, error }));
const saved = inActiveSession(saveFx.done, ({ session }) => session);
const saveFailed = inActiveSession(saveFx.fail, ({ session }) => session)
  .map(({ params: { session, change }, error }) => ({ session, change, error }));

export const $instructions = createStore<View>({ status: 'idle' })
  .on(loadFx, () => ({ status: 'loading' }))
  .on(loaded, (_, { result }) => ({ status: 'ready', data: result, draft: activeDraft(result) }))
  .on(instructionTransfer.imported, (view, { data }) => view.status === 'ready' ? { ...view, data } : view)
  .on(loadFailed, (_, { error }) => ({ status: 'error', code: errorCode(error) }))
  .on(instructionDraftChanged, (view, patch) => view.status === 'ready' ? { ...view, draft: { ...view.draft, ...patch } } : view)
  .on(saveFx, (view) => view.status === 'ready' ? { ...view, status: 'saving', error: undefined } : view)
  .on(saved, (view, { params: { change }, result }) => {
    const next = activeDraft(result);
    const previous = view.status === 'saving' ? activeDraft(view.data) : undefined;
    const keepDraft = view.status === 'saving' && (change.kind === 'rename' || change.kind === 'copy') &&
      (view.draft.text !== previous?.text || view.draft.worldId !== previous.worldId || view.draft.baseId !== previous.baseId ||
        view.draft.revision !== previous.revision);
    return { status: 'ready', data: result, draft: keepDraft ? view.draft : next };
  })
  .on(saveFailed, (view, { change, error }) => view.status === 'saving' ? {
    ...view, status: 'ready', error: change.kind === 'clear' ? errorCode(error) : undefined,
  } : view)
  .reset(sessionEnded);

export const $instructionDirty = $instructions.map((view) => {
  if (view.status !== 'ready' && view.status !== 'saving') return false;
  const initial = activeDraft(view.data);
  return view.draft.baseId !== initial.baseId || view.draft.revision !== initial.revision ||
    view.draft.text !== initial.text || (view.draft.worldId ?? null) !== (initial.worldId ?? null);
});

export const changeInstructionFx = attach({
  source: { session: $activeSession, view: $instructions, transfer: instructionTransfer.$state },
  async effect({ session, view, transfer }, change: Change) {
    if (!session || view.status !== 'ready' || transfer.pending) return false;
    const text = readInstructionText(view.draft.text);
    if ((change.kind === 'create' || change.kind === 'update') && !text) return false;
    const { worldId, revision, baseId } = view.draft;
    if (change.kind === 'update' && (change.id !== baseId || revision === undefined)) {
      throw new ApiError(409, 'preset_conflict');
    }
    await saveFx({ session, change, draft: text ? { text, worldId } : undefined, revision });
    return !session.signal.aborted;
  },
});

export const instructionPresetControls = createPresetControlsModel(changeInstructionFx);

sample({
  clock: instructionsOpened,
  source: { session: $activeSession, view: $instructions, transfer: instructionTransfer.$state },
  filter: ({ session, view, transfer }) => {
    if (!session || transfer.pending || view.status === 'loading' || view.status === 'saving') return false;
    if (view.status !== 'ready') return true;
    const initial = activeDraft(view.data);
    return view.draft.baseId === initial.baseId && view.draft.revision === initial.revision &&
      view.draft.text === initial.text && (view.draft.worldId ?? null) === (initial.worldId ?? null);
  },
  fn: ({ session }) => session!,
  target: loadFx,
});
sample({ clock: [loadFailed, saveFailed], target: protectedRequestFailed });
