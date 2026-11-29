import type { WorldEntriesResult, WorldEntryRef, WorldSearchResult } from '@kuroko/contracts/tools';
import type { WorldLookup } from '@kuroko/tool-runtime';
import type { createRealmStore } from './realmStore';
import type { SemanticHit } from './semantic/vectorIndex';
import type { createWorldSearchManager } from './semantic/manager';
import { worldRecordKey, worldRecords, type WorldRecord } from './worldRecords';

const resultLimit = 5;
const snippetLength = 280;
const snippetLeadingContext = 64;
const titleLength = 120;

export function createWorldLookup(findRealm: ReturnType<typeof createRealmStore>['find'], semantic: Pick<ReturnType<typeof createWorldSearchManager>, 'search'>) {
  return (userId: number, worldId?: string | null): WorldLookup | undefined => {
    const saved = worldId ? findRealm(userId, worldId) : undefined;
    if (saved) {
      const records = new Map(Array.from(worldRecords(saved.realm), (record) => [worldRecordKey(record.ref), record]));
      return {
        async search(query, signal) {
          const lexical = rankLexical(records, query);
          const search = await semantic.search(userId, saved, records.size ? [...new Set(query)] : [], signal);
          const dense = search?.hits;
          const hits = dense ? rankHybrid(lexical, dense, records) : lexical;
          return { ...(search && { mode: dense ? 'hybrid' as const : 'lexical' as const }),
            matches: hits.slice(0, resultLimit).map(({ key, offset }) => match(records.get(key)!, offset)) };
        },
        getEntries: (refs) => getEntries(records, refs),
      };
    }
  };
}

function excerpt(text: string, length: number, offset = 0) {
  const end = offset + length;
  const clipped = text.slice(offset, end).toWellFormed().trim();
  return `${offset ? '…' : ''}${clipped}${end < text.length ? '…' : ''}`;
}

function normalize(text: string) {
  return text.trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ');
}

function match({ ref, entry, sectionTitle, summary }: WorldRecord, offset: number): WorldSearchResult['matches'][number] {
  return {
    ref, title: excerpt(entry.title.trim(), titleLength),
    ...(sectionTitle !== undefined && { sectionTitle: excerpt(sectionTitle.trim(), titleLength) }),
    snippet: excerpt(offset ? entry.content : summary || entry.content, snippetLength, offset),
  };
}

type LexicalHit = SemanticHit & { priority: number; count: number; exact: number };

function rankLexical(records: ReadonlyMap<string, WorldRecord>, query: readonly string[]) {
  const terms = new Set(query.map(normalize));
  const patterns = [...terms].map((term) => new RegExp(
    term.split(' ').map((word) => RegExp.escape(word).replaceAll('е', '[её]')).join('\\s+'), 'iu',
  ));
  const ranked: LexicalHit[] = [];

  for (const [key, { entry, summary }] of records) {
    const title = entry.title.trim();
    let priority = 0;
    let count = 0;
    let firstOffset = Infinity;
    for (const pattern of patterns) {
      const titleMatch = pattern.exec(title);
      const contentMatch = pattern.exec(entry.content);
      const tagMatch = entry.tags?.some((tag) => pattern.test(tag));
      if (!titleMatch && !contentMatch && !tagMatch && !(summary && pattern.test(summary))) continue;
      count++;
      const exactTitle = titleMatch?.[0].length === title.length;
      priority = Math.max(priority, exactTitle ? 4 : titleMatch ? 3 : tagMatch ? 2 : 1);
      if (contentMatch) firstOffset = Math.min(firstOffset, contentMatch.index);
    }
    if (count) ranked.push({ key, priority, count,
      offset: Number.isFinite(firstOffset) ? Math.max(0, firstOffset - snippetLeadingContext) : 0,
      exact: terms.has(normalize(title)) ? 2 : entry.tags?.some((tag) => terms.has(normalize(tag))) ? 1 : 0,
    });
  }
  return ranked.sort((a, b) => b.priority - a.priority || b.count - a.count);
}

function rankHybrid(lexical: LexicalHit[], dense: SemanticHit[][], records: ReadonlyMap<string, WorldRecord>) {
  const scores = new Map<string, SemanticHit & { score: number }>();
  const rankings = dense.map((list) => list.filter(({ key, offset }) => {
    const record = records.get(key);
    return record && offset < record.entry.content.length;
  }));
  for (const list of [...rankings, lexical]) {
    const seen = new Set<string>();
    for (const hit of list) {
      if (seen.has(hit.key)) continue;
      seen.add(hit.key);
      const candidate = scores.get(hit.key) ?? { ...hit, score: 0 };
      candidate.score += 1 / (60 + seen.size);
      scores.set(hit.key, candidate);
    }
  }

  const selected = new Map<string, SemanticHit>(lexical.filter(({ exact }) => exact).sort((a, b) => b.exact - a.exact)
    .map((hit) => [hit.key, hit] as const));
  const firstPerQuery = rankings.length > 1 ? rankings.flatMap(([first]) => first ? [first] : []) : [];
  for (const hit of [...firstPerQuery, ...[...scores.values()].sort((a, b) => b.score - a.score)]) {
    if (selected.size >= resultLimit) break;
    if (!selected.has(hit.key)) selected.set(hit.key, hit);
  }
  return [...selected.values()];
}

function getEntries(records: ReadonlyMap<string, WorldRecord>, refs: readonly WorldEntryRef[]): WorldEntriesResult {
  const entries: WorldEntriesResult['entries'] = [];
  const missing: WorldEntryRef[] = [];
  for (const ref of refs) {
    const record = records.get(worldRecordKey(ref));
    if (record) entries.push({ ref, title: record.entry.title, content: record.entry.content,
      ...(record.sectionTitle !== undefined && { sectionTitle: record.sectionTitle }) });
    else missing.push(ref);
  }
  return { entries, missing };
}
