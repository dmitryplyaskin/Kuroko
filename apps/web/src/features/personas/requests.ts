import { createEffect, sample } from 'effector';
import type { CreatePersona, PersonaList, PersonaListQuery, SavedPersona } from '@kuroko/contracts/personas';
import { inActiveSession, protectedRequestFailed, type ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';

export const personasPath = '/personas';
export const personaPath = (id: string) => `${personasPath}/${encodeURIComponent(id)}`;
export const personaAvatarUrl = (id: string, revision: number) => `/api${personaPath(id)}/avatar?v=${revision}`;

export function requestPersonas(session: ActiveSession, query: PersonaListQuery, signal?: AbortSignal) {
  const params = new URLSearchParams({
    q: query.q.trim(), sort: query.sort, variables: query.variables, favorites: query.favorites ? '1' : '0', offset: String(query.offset),
  });
  return sessionRequest<PersonaList>(session, `${personasPath}?${params}`, { signal });
}

export function requestPersona(session: ActiveSession, id: string) {
  return sessionRequest<SavedPersona>(session, personaPath(id));
}

export function createPersona(session: ActiveSession, body: CreatePersona) {
  return sessionRequest<SavedPersona>(session, personasPath, { method: 'POST', body });
}

export function personaEffect<Params extends { session: ActiveSession }, Result>(request: (params: Params) => Promise<Result>) {
  const effect = createEffect(request);
  sample({
    clock: inActiveSession(effect.fail, ({ session }) => session),
    fn: ({ params, error }) => ({ session: params.session, error }),
    target: protectedRequestFailed,
  });
  return effect;
}
