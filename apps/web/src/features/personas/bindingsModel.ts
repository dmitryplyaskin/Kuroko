import type { PersonaBindingContext, PersonaBindingDetails, PersonaBindingUpdate } from '@kuroko/contracts/personas';
import { combine, createEvent, createStore, sample } from 'effector';
import { $activeSession, inActiveSession, sessionEnded, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';
import { errorCode, type ErrorCode } from '../../shared/http/api';
import { $chatId, $chatSummary } from '../chat/model';
import { personaEffect, personaPath } from './requests';

type Request = { session: ActiveSession; id: string; context: PersonaBindingContext };
type State = {
  request: Request;
  bindings?: PersonaBindingDetails;
  pending: boolean;
  saving?: PersonaBindingUpdate;
  error?: ErrorCode;
};

function bindingPath({ id, context: { realmId, chatId } }: Request) {
  const query = new URLSearchParams();
  if (realmId) query.set('realmId', realmId);
  if (chatId) query.set('chatId', chatId);
  return `${personaPath(id)}/bindings${query.size ? `?${query}` : ''}`;
}

export const $personaBindingContext = combine($chatSummary.map((chat) => chat?.realmId ?? null), $chatId,
  (realmId, chatId): PersonaBindingContext => ({ realmId: realmId ?? undefined, chatId: chatId || undefined }));
export const personaBindingsOpened = createEvent<string>();
export const personaBindingsClosed = createEvent();
export const personaBindingChanged = createEvent<PersonaBindingUpdate>();
const $personaId = createStore<string | null>(null).on(personaBindingsOpened, (_, id) => id).reset(personaBindingsClosed, sessionEnded);
const readFx = personaEffect((request: Request) => sessionRequest<PersonaBindingDetails>(request.session, bindingPath(request)));
const writeFx = personaEffect((request: Request & { change: PersonaBindingUpdate }) =>
  sessionRequest<PersonaBindingDetails>(request.session, bindingPath(request), { method: 'PUT', body: request.change }));
const updated = inActiveSession(writeFx.done, ({ session }) => session);

export const $personaBindings = createStore<State | null>(null)
  .on(readFx, (_, request) => ({ request, pending: true }))
  .on(writeFx, (state, request) => ({ request, bindings: state?.bindings, pending: true, saving: request.change }))
  .on([readFx.done, updated], (state, { params, result }) =>
    state?.request === params ? { request: params, bindings: result, pending: false } : state)
  .on([readFx.fail, writeFx.fail], (state, { params, error }) =>
    state?.request === params ? { request: params, bindings: state.bindings, pending: false, error: errorCode(error) } : state)
  .reset(personaBindingsClosed, sessionEnded);

const source = { session: $activeSession, context: $personaBindingContext, id: $personaId, state: $personaBindings };
sample({
  clock: [personaBindingsOpened, $personaBindingContext.updates],
  source,
  filter: ({ session, id, context, state }) =>
    session !== null && id !== null && (!state?.pending || state.request.id !== id || state.request.context !== context),
  fn: ({ session, id, context }): Request => ({ session: session!, id: id!, context }),
  target: readFx,
});
sample({
  clock: updated,
  source,
  filter: ({ id, state }, { params }) => id !== null && state?.request !== params && !state?.saving,
  fn: ({ session, id, context }): Request => ({ session: session!, id: id!, context }),
  target: readFx,
});
sample({
  clock: personaBindingChanged,
  source,
  filter: ({ session, id, context, state }, { scope, targetId }) =>
    session !== null && id !== null && Boolean(state?.bindings) && !state?.pending &&
    state?.request.id === id && state.request.context === context && (scope === 'default' || Boolean(targetId)),
  fn: ({ session, id, context }, change) => ({ session: session!, id: id!, context, change }),
  target: writeFx,
});
