import type { Realm, RealmEntry } from '@kuroko/contracts/realms';
import type { WorldEntriesResult, WorldEntryRef, WorldSearchResult } from '@kuroko/contracts/tools';
import type { WorldLookup } from '@kuroko/tool-runtime';
import type { createRealmStore } from './realmStore';

const resultLimit = 5;
const snippetLength = 280;
const snippetLeadingContext = 64;
const titleLength = 120;

export function createWorldLookup(findRealm: ReturnType<typeof createRealmStore>['find']) {
  return (userId: number, worldId?: string | null): WorldLookup | undefined => {
    const saved = worldId ? findRealm(userId, worldId) : undefined;
    if (saved) {
      const { realm } = saved;
      return { search: (query) => searchWorld(realm, query), getEntries: (refs) => getEntries(realm, refs) };
    }
  };
}

function excerpt(text: string, length: number, offset = 0) {
  const end = offset + length;
  const clipped = text.slice(offset, end).toWellFormed().trim();
  return `${offset ? '…' : ''}${clipped}${end < text.length ? '…' : ''}`;
}

function searchWorld(realm: Realm, query: readonly string[]): WorldSearchResult {
  const terms = new Set(query.map((term) => term.toLowerCase().replaceAll('ё', 'е').split(/\s+/u).join(' ')));
  const patterns = [...terms].map((term) => new RegExp(
    term.split(' ').map((word) => RegExp.escape(word).replaceAll('е', '[её]')).join('\\s+'), 'iu',
  ));
  const ranked: { match: WorldSearchResult['matches'][number]; priority: number; count: number }[] = [];

  function findMatch(ref: WorldEntryRef, entry: RealmEntry, sectionTitle?: string) {
    const title = entry.title.trim();
    let priority = 0;
    let count = 0;
    let firstOffset = Infinity;
    for (const pattern of patterns) {
      const titleMatch = pattern.exec(title);
      const contentMatch = pattern.exec(entry.content);
      const tagMatch = entry.tags?.some((tag) => pattern.test(tag));
      if (!titleMatch && !contentMatch && !tagMatch) continue;
      count++;
      const exactTitle = titleMatch?.[0].length === title.length;
      priority = Math.max(priority, exactTitle ? 4 : titleMatch ? 3 : tagMatch ? 2 : 1);
      if (contentMatch) firstOffset = Math.min(firstOffset, contentMatch.index);
    }
    if (!count) return;

    const offset = Number.isFinite(firstOffset) ? Math.max(0, firstOffset - snippetLeadingContext) : 0;
    ranked.push({ priority, count, match: {
      ref, title: excerpt(title, titleLength),
      ...(sectionTitle !== undefined && { sectionTitle: excerpt(sectionTitle.trim(), titleLength) }),
      snippet: excerpt(entry.content, snippetLength, offset),
    } });
  }

  for (const entry of realm.lorebook ?? []) findMatch({ entryId: entry.id }, entry);
  for (const { id: sectionId, title: sectionTitle, entries } of realm.sections ?? []) {
    for (const entry of entries) findMatch({ entryId: entry.id, sectionId }, entry, sectionTitle);
  }
  ranked.sort((a, b) => b.priority - a.priority || b.count - a.count);
  return { matches: ranked.slice(0, resultLimit).map(({ match }) => match) };
}

function getEntries(realm: Realm, refs: readonly WorldEntryRef[]): WorldEntriesResult {
  const entries: WorldEntriesResult['entries'] = [];
  const missing: WorldEntryRef[] = [];
  for (const ref of refs) {
    const section = ref.sectionId === undefined ? undefined : realm.sections?.find(({ id }) => id === ref.sectionId);
    const records = ref.sectionId === undefined ? realm.lorebook : section?.entries;
    const entry = records?.find(({ id }) => id === ref.entryId);
    if (entry) entries.push({ ref, title: entry.title, content: entry.content, ...(section && { sectionTitle: section.title }) });
    else missing.push(ref);
  }
  return { entries, missing };
}
