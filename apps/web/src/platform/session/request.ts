import { api, apiResponse } from '../../shared/http/api';
import type { ActiveSession } from './model';

type RequestOptions = Omit<NonNullable<Parameters<typeof apiResponse>[1]>, 'account'>;

// Only routes known to persist data belong here; POST can also be a read operation.
const mutations: ReadonlyArray<{ domain: string; method: string; path: RegExp }> = [
  { domain: 'chats', method: 'POST', path: /^\/chats(?:\/[^/]+\/(?:open|copy|gm-reply))?\/?$/ },
  { domain: 'chats', method: 'PUT', path: /^\/chats\/[^/]+(?:\/(?:variables|title|reply-variant))?\/?$/ },
  { domain: 'chats', method: 'DELETE', path: /^\/chats\/[^/]+\/?$/ },
  { domain: 'realms', method: 'POST', path: /^\/realms(?:\/[^/]+\/embedding-index)?\/?$/ },
  { domain: 'realms', method: 'PUT', path: /^\/realms\/[^/]+(?:\/favorite)?\/?$/ },
  { domain: 'realms', method: 'DELETE', path: /^\/realms\/[^/]+\/?$/ },
  { domain: 'personas', method: 'POST', path: /^\/personas\/?$/ },
  { domain: 'personas', method: 'PUT', path: /^\/personas\/(?:active|bindings|[^/]+(?:\/(?:bindings|favorite))?)\/?$/ },
  { domain: 'personas', method: 'DELETE', path: /^\/personas\/[^/]+\/?$/ },
  { domain: 'agents', method: 'POST', path: /^\/agents\/?$/ },
  { domain: 'agents', method: 'PUT', path: /^\/agents\/[^/]+\/?$/ },
  { domain: 'agents', method: 'DELETE', path: /^\/agents\/[^/]+\/?$/ },
];

function forSession(session: ActiveSession, { signal, ...options }: RequestOptions = {}) {
  return {
    ...options,
    account: session.user.id,
    signal: signal ? AbortSignal.any([session.signal, signal]) : session.signal,
  };
}

export async function sessionRequest<T>(session: ActiveSession, path: string, options?: RequestOptions) {
  const result = await api<T>(path, forSession(session, options));
  const route = path.split('?')[0] ?? '';
  const domain = mutations.find((item) => item.method === (options?.method ?? 'GET') && item.path.test(route))?.domain;
  if (domain && !session.signal.aborted && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('kuroko:data-changed', { detail: { session, domain } }));
  }
  return result;
}

export function sessionResponse(session: ActiveSession, path: string, options?: RequestOptions) {
  return apiResponse(path, forSession(session, options));
}
