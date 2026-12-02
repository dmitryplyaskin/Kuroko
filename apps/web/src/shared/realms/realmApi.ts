import type { RealmList, RealmListQuery } from '@kuroko/contracts/realms';
import type { ActiveSession } from '../../platform/session/model';
import { sessionRequest } from '../../platform/session/request';

export function requestRealmList({ session, signal, query }: {
  session: ActiveSession; signal: AbortSignal; query: RealmListQuery;
}) {
  const params = new URLSearchParams({ q: query.q, sort: query.sort, limit: String(query.limit), offset: String(query.offset) });
  const { author, tags, starts, favorites } = query.filters;
  if (author) params.set('author', author);
  for (const tag of tags) params.append('tag', tag);
  if (starts !== 'any') params.set('starts', starts);
  if (favorites) params.set('favorites', '1');
  return sessionRequest<RealmList>(session, `/realms?${params}`, { signal });
}
