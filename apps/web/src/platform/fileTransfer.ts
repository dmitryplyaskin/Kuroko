import { createEffect, createEvent, createStore, sample } from 'effector';
import type { ImportReport } from '../shared/browser/transferFile';
import { ApiError, errorCode, type ErrorCode } from '../shared/http/api';
import { $activeSession, inActiveSession, protectedRequestFailed, sessionEnded, type ActiveSession } from './session/model';

type ExportRequest = { kind: 'export'; name?: string; id?: string };
type Request = { kind: 'import'; file: File } | ExportRequest;
type Imported<T> = { report: ImportReport; data: T };
type State = { pending?: Request['kind']; report?: ImportReport; error?: ErrorCode; exportId?: string };

export function createFileTransfer<T>({ importFile, exportFile }: {
  importFile: (session: ActiveSession, file: File) => Promise<Imported<T>>;
  exportFile: (session: ActiveSession, request: ExportRequest) => void | Promise<void>;
}) {
  const requested = createEvent<Request>();
  const run = createEffect(async ({ session, request }: { session: ActiveSession; request: Request }) => {
    if (request.kind === 'import') return importFile(session, request.file);
    await exportFile(session, request);
  });
  const done = inActiveSession(run.done, ({ session }) => session);
  const failed = inActiveSession(run.fail, ({ session }) => session);
  const imported = done.filterMap(({ params, result }) => result ? { session: params.session, ...result } : undefined);
  const $state = createStore<State>({})
    .on(run, (_, { request }) => ({ pending: request.kind, exportId: request.kind === 'export' ? request.id : undefined }))
    .on(done, (_, { result }) => ({ report: result?.report }))
    .on(failed, (state, { error }) => ({ error: errorCode(error), exportId: state.exportId }))
    .reset(sessionEnded);

  sample({
    clock: requested, source: { session: $activeSession, state: $state },
    filter: ({ session, state }) => session !== null && !state.pending,
    fn: ({ session }, request) => ({ session: session!, request }), target: run,
  });
  sample({ clock: failed, fn: ({ params, error }) => ({ session: params.session, error }), target: protectedRequestFailed });
  return { $state, requested, imported };
}

export async function importWithWorld<T>(worldId: string | null | undefined, create: (worldId?: string) => Promise<T>) {
  try {
    return { data: await create(worldId ?? undefined) };
  } catch (error) {
    if (!worldId || !(error instanceof ApiError) || error.code !== 'realm_not_found') throw error;
    return { data: await create(), warning: 'transfer_world_missing' as const };
  }
}
