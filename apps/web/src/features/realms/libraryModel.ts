import type { Realm, SavedRealm } from '@kuroko/contracts/realms';
import { createEffect, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { ApiError, errorCode } from '../../shared/http/api';
import { importItems, type ImportReport } from '../../shared/browser/transferFile';
import {
  $realmEditor, $realmList, listRealmsFx, newRealmId, realmEditorCreated, realmEditorOpened, saveRealmFx, type RealmSaveIssue,
} from './model';
import { readRealmFile, type ImportedRealm } from './realmFile';

type FileImport = { files: [File, ...File[]]; labels: Parameters<typeof readRealmFile>[1] };
type ImportInput = FileImport | { copy: Realm };
type ImportResult = { saved: SavedRealm } | { draft: ImportedRealm } | { copy: Realm } | { batch: ImportReport };
type ImportState = { pending: boolean; copy?: Realm; issue?: RealmSaveIssue; report?: ImportReport };

export const realmImportPicked = createEvent<FileImport>();
export const realmImportCopyRequested = createEvent();
export const realmImportConflictClosed = createEvent();

const importFx = createEffect(async ({ input, session }: { input: ImportInput; session: ActiveSession }): Promise<ImportResult> => {
  if ('files' in input && input.files.length > 1) {
    const batch = await importItems(input.files, session.signal, (file) => file.name, async (file) => {
      const source = await readRealmFile(file, input.labels);
      session.signal.throwIfAborted();
      await saveRealmFx({ session, realm: source.realm });
      if (source.source === 'sillytavern' && source.avatarFailed) return 'transfer_avatar_missing';
    });
    return { batch };
  }
  const source = 'files' in input ? await readRealmFile(input.files[0], input.labels) : { source: 'copy' as const, realm: input.copy };
  session.signal.throwIfAborted();
  if (source.source === 'sillytavern') return { draft: source };
  try {
    return { saved: await saveRealmFx({ session, realm: source.realm }) };
  } catch (error) {
    if (source.source === 'kuroko' && errorCode(error) === 'realm_id_taken') {
      return { copy: { ...source.realm, id: newRealmId() } };
    }
    throw error;
  }
});

const completed = inActiveSession(importFx.done, ({ session }) => session);
const imported = completed.map(({ result }) => result);
const failed = inActiveSession(importFx.fail, ({ session }) => session);
const initial: ImportState = { pending: false };

export const $realmImport = createStore(initial)
  .on(importFx, (_, { input }) => ({ pending: true, copy: 'copy' in input ? input.copy : undefined }))
  .on(imported, (_, result) => 'copy' in result ? { pending: false, copy: result.copy }
    : 'batch' in result ? { pending: false, report: result.batch } : initial)
  .on(failed, (state, { error }) => ({
    ...state, pending: false, issue: { code: errorCode(error), field: error instanceof ApiError ? error.field : undefined },
  }))
  .on(realmImportConflictClosed, (state) => state.pending ? state : initial)
  .reset(sessionEnded);

sample({
  clock: realmImportPicked,
  source: { session: $activeSession, editor: $realmEditor, importing: $realmImport },
  filter: ({ session, editor, importing }) => session !== null && editor === null && !importing.pending,
  fn: ({ session }, input) => ({ session: session!, input }),
  target: importFx,
});
sample({
  clock: realmImportCopyRequested,
  source: { session: $activeSession, importing: $realmImport },
  filter: ({ session, importing }) => session !== null && !importing.pending && importing.copy !== undefined,
  fn: ({ session, importing }) => ({ session: session!, input: { copy: importing.copy! } }),
  target: importFx,
});
sample({ clock: imported.filterMap((result) => 'draft' in result ? result.draft : undefined), target: realmEditorCreated });
sample({ clock: imported.filterMap((result) => 'saved' in result ? result.saved.id : undefined), target: realmEditorOpened });
sample({
  clock: completed,
  source: $realmList,
  filter: (current, { params, result }) => 'batch' in result && result.batch.imported > 0 &&
    current?.params.session === params.session && !current.params.signal.aborted,
  fn: (current) => ({ ...current!.params }),
  target: listRealmsFx,
});
