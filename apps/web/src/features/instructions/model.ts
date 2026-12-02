import { isWorldBinding, readInstructionContent, type CreateInstructionPreset, type InstructionDraft, type InstructionSection,
  type InstructionSettings } from '@kuroko/contracts/instructions';
import { readPresetName, type PresetAction } from '@kuroko/contracts/presets';
import { attach, createEffect, createEvent, createStore, sample } from 'effector';
import { createPresetControlsModel, requestPresetAction } from '../../platform/presets';
import { importNamedPreset } from '../../platform/presets/importPreset';
import { createFileTransfer, importWithWorld } from '../../platform/fileTransfer';
import { inActiveSession, $activeSession, protectedRequestFailed, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { ApiError, errorCode, type ErrorCode } from '../../shared/http/api';
import { downloadTransferFile, fileRecord, importItems, readTransferFile, transferItemLabel } from '../../shared/browser/transferFile';
import { editInstructionSections, type InstructionSectionEdit } from './editInstructionSections';
import { convertSillyTavernPreset, type SillyTavernPresetLabels } from './sillyTavernPreset';

type Change = PresetAction;
type Draft = { sections: InstructionSection[]; worldId?: string | null; worldTitle?: string; revision?: number; baseId?: string };
type Editor = { status: 'ready' | 'saving'; data: InstructionSettings; draft: Draft };
type View = Editor | { status: 'idle' | 'loading' } | { status: 'error'; code: ErrorCode };

const path = '/settings/instructions';
const presetsPath = `${path}/presets`;
export const instructionsOpened = createEvent();
export const instructionDraftStarted = createEvent();
export const instructionWorldChanged = createEvent<Pick<Draft, 'worldId' | 'worldTitle'> & { baseText?: string }>();
export const instructionSectionEdited = createEvent<InstructionSectionEdit>();

export function requestInstructionSettings(session: ActiveSession, signal?: AbortSignal) {
  return sessionRequest<InstructionSettings>(session, path, { signal });
}

function createInstruction(session: ActiveSession, input: CreateInstructionPreset) {
  return sessionRequest<InstructionSettings>(session, presetsPath, { method: 'POST', body: input });
}

export const instructionTransfer = createFileTransfer({
  async importFile(session, file, { labels }: { kind: 'import'; file: File; labels: SillyTavernPresetLabels }) {
    const entries = await readTransferFile(file, 'instructions', (document) => {
      const preset = convertSillyTavernPreset(document, file.name, labels);
      return preset && [preset];
    });
    let data = await requestInstructionSettings(session);
    const report = await importItems(entries, session.signal, transferItemLabel, async (value) => {
      const input = fileRecord(value);
      const name = readPresetName(input.name);
      if (!name) throw new ApiError(400, 'preset_name_invalid', 'name');
      const content = readInstructionContent(input);
      if (!content || !isWorldBinding(input.worldId)) throw new ApiError(400, 'instruction_text_invalid', 'text');
      const result = await importWithWorld(input.worldId, (worldId) => importNamedPreset(name, data.presets, session.signal,
        (availableName) => createInstruction(session, { name: availableName, ...content, worldId, apply: false })));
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
    downloadTransferFile('instructions', entries.map(({ name, text, sections, worldId }) => ({ name, text, sections, worldId })), id ? entries[0]?.name : undefined);
  },
});

const loadFx = createEffect(({ session }: { session: ActiveSession; selectedId?: string | null }) => requestInstructionSettings(session));
const saveFx = createEffect(({ session, change, draft, revision }: { session: ActiveSession; change: Change; draft?: InstructionDraft; revision?: number }) => {
  switch (change.kind) {
    case 'create':
      return createInstruction(session, { name: change.name, ...draft!, apply: false });
    case 'update':
      return sessionRequest<InstructionSettings>(session, `${presetsPath}/${encodeURIComponent(change.id)}`, { method: 'PUT', body: { ...draft, revision } });
    case 'apply':
      return requestInstructionSettings(session).then((data) => {
        if (!data.presets.some(({ id }) => id === change.id)) throw new ApiError(404, 'preset_not_found');
        return data;
      });
    default:
      return requestPresetAction<InstructionSettings>(session, presetsPath, change);
  }
});

function presetDraft({ presets }: InstructionSettings, selectedId?: string | null): Draft {
  const active = presets.find(({ id }) => id === selectedId);
  return {
    sections: active?.sections ?? [{ type: 'base', id: 'base', text: active?.text ?? '' }],
    worldId: active?.worldId, worldTitle: active?.worldTitle,
    revision: active?.revision, baseId: active?.id,
  };
}

function sameDraft(draft: Draft, initial: Draft) {
  return draft.baseId === initial.baseId && draft.revision === initial.revision &&
    (draft.worldId ?? null) === (initial.worldId ?? null) &&
    (draft.sections === initial.sections || JSON.stringify(draft.sections) === JSON.stringify(initial.sections));
}

const loaded = inActiveSession(loadFx.done, ({ session }) => session);
const loadFailed = inActiveSession(loadFx.fail, ({ session }) => session)
  .map(({ params: { session }, error }) => ({ session, error }));
const saved = inActiveSession(saveFx.done, ({ session }) => session);
const saveFailed = inActiveSession(saveFx.fail, ({ session }) => session)
  .map(({ params: { session }, error }) => ({ session, error }));

export const $instructions = createStore<View>({ status: 'idle' })
  .on(loadFx, () => ({ status: 'loading' }))
  .on(loaded, (_, { params, result }) => ({ status: 'ready', data: result,
    draft: presetDraft(result, params.selectedId === undefined ? result.activePresetId : params.selectedId) }))
  .on(instructionTransfer.imported, (view, { data }) => view.status === 'ready' ? { ...view, data } : view)
  .on(loadFailed, (_, { error }) => ({ status: 'error', code: errorCode(error) }))
  .on(instructionSectionEdited, (view, edit) => view.status === 'ready'
    ? { ...view, draft: { ...view.draft, sections: editInstructionSections(view.draft.sections, edit) } } : view)
  .on(instructionDraftStarted, (view) => view.status === 'ready' ? { ...view, draft: presetDraft(view.data) } : view)
  .on(instructionWorldChanged, (view, { baseText, ...patch }) => view.status === 'ready' ? {
    ...view, draft: { ...view.draft, ...patch, sections: baseText === undefined ? view.draft.sections
      : editInstructionSections(view.draft.sections, { kind: 'update', id: 'base', patch: { text: baseText } }) },
  } : view)
  .on(saveFx, (view) => view.status === 'ready' ? { ...view, status: 'saving' } : view)
  .on(saved, (view, { params: { change }, result }) => {
    if (view.status !== 'saving') return view;
    const id = view.draft.baseId;
    const nextId = change.kind === 'apply' ? change.id
      : change.kind === 'create' ? result.presets.find(({ name }) => name === change.name)?.id : id;
    const next = presetDraft(result, nextId);
    const keepDraft = (change.kind === 'rename' || change.kind === 'copy') && !sameDraft(view.draft, presetDraft(view.data, id));
    return { status: 'ready', data: result, draft: keepDraft ? view.draft : next };
  })
  .on(saveFailed, (view) => view.status === 'saving' ? { ...view, status: 'ready' } : view)
  .reset(sessionEnded);

export const $instructionDirty = $instructions.map((view) => {
  if (view.status !== 'ready' && view.status !== 'saving') return false;
  return !sameDraft(view.draft, presetDraft(view.data, view.draft.baseId));
});

export const changeInstructionFx = attach({
  source: { session: $activeSession, view: $instructions, transfer: instructionTransfer.$state },
  async effect({ session, view, transfer }, change: Change) {
    if (!session || view.status !== 'ready' || transfer.pending) return false;
    const content = readInstructionContent(view.draft);
    if ((change.kind === 'create' || change.kind === 'update') && !content) return false;
    const { worldId, revision, baseId } = view.draft;
    if (change.kind === 'update' && (change.id !== baseId || revision === undefined)) {
      throw new ApiError(409, 'preset_conflict');
    }
    await saveFx({ session, change, draft: content ? { ...content, worldId } : undefined, revision });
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
    return sameDraft(view.draft, presetDraft(view.data, view.draft.baseId));
  },
  fn: ({ session, view }) => ({ session: session!, selectedId: view.status === 'ready' ? view.draft.baseId ?? null : undefined }),
  target: loadFx,
});
sample({ clock: [loadFailed, saveFailed], target: protectedRequestFailed });
