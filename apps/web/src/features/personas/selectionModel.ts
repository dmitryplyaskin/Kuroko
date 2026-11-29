import type { PersonaSelection, PersonaSelectionResult } from '@kuroko/contracts/personas';
import { createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import { personaEffect, personasPath } from './requests';

const path = `${personasPath}/active`;
const pendingChanges = new WeakMap<ActiveSession, Promise<unknown>>();
type ReadRequest = { session: ActiveSession };
type SelectionState = { selected?: PersonaSelectionResult; pending?: true; read?: ReadRequest; savingId?: string; error?: ErrorCode };
export const personaSelectionRequested = createEvent<string>();
export const personaRestorationRequested = createEvent<string>();
export const personaSelectionOpened = createEvent();
export const personaSelectionApplied = createEvent<PersonaSelectionResult>();

export function requestPersonaSelection(session: ActiveSession, signal?: AbortSignal) {
  return sessionRequest<PersonaSelectionResult>(session, path, { signal });
}

// Chat navigation and manual selection both update the account's active persona.
export async function runPersonaSelectionChange<Result>(session: ActiveSession, change: () => Promise<Result>): Promise<Result> {
  const previous = pendingChanges.get(session);
  const current = previous ? previous.then(change, change) : change();
  pendingChanges.set(session, current);
  try {
    return await current;
  } finally {
    if (pendingChanges.get(session) === current) pendingChanges.delete(session);
  }
}

const readFx = personaEffect(({ session }: ReadRequest) => requestPersonaSelection(session));
const writeFx = personaEffect(({ session, id }: PersonaSelection & { session: ActiveSession; targetId: string }) =>
  runPersonaSelectionChange(session,
    () => sessionRequest<PersonaSelectionResult>(session, path, { method: 'PUT', body: { id } })));

export const $personaSelection = createStore<SelectionState>({})
  .on(readFx, ({ selected }, read) => ({ selected, pending: true, read }))
  .on(writeFx, ({ selected }, { targetId }) => ({ selected, pending: true, savingId: targetId }))
  .on(inActiveSession(readFx.done, ({ session }) => session), (state, { params, result }) =>
    state.read === params ? { selected: result } : state)
  .on(inActiveSession(writeFx.done, ({ session }) => session), (_, { result }) => ({ selected: result }))
  .on(inActiveSession(readFx.fail, ({ session }) => session), (state, { params, error }) =>
    state.read === params ? { selected: state.selected, error: errorCode(error) } : state)
  .on(inActiveSession(writeFx.fail, ({ session }) => session), ({ selected }, { error }) => ({ selected, error: errorCode(error) }))
  .on(personaSelectionApplied, (state, selected) => state.savingId ? { ...state, selected } : { selected })
  .reset(sessionEnded);

export const $selectedPersona = $personaSelection.map(({ selected }) => selected && selected.id !== null ? selected : null);

const source = { session: $activeSession, selection: $personaSelection };
sample({
  clock: personaSelectionOpened,
  source,
  filter: ({ session, selection }) => session !== null && !selection.pending,
  fn: ({ session }) => ({ session: session! }),
  target: readFx,
});
sample({
  clock: personaSelectionRequested,
  source,
  filter: ({ session, selection }) => session !== null && !selection.pending && selection.selected !== undefined,
  fn: ({ session, selection }, targetId) => ({ session: session!, targetId, id: selection.selected?.id === targetId ? null : targetId }),
  target: writeFx,
});
sample({
  clock: personaRestorationRequested,
  source,
  filter: ({ session, selection }, id) => session !== null && !selection.pending && selection.selected?.id !== id,
  fn: ({ session }, id) => ({ session: session!, targetId: id, id }),
  target: writeFx,
});
