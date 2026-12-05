import type { JsonObject, LlmTool } from '@kuroko/contracts/llm';
import { realmSearchMaxLength } from '@kuroko/contracts/realms';
import { readWorldEntryRefs, worldEntryRefLimit, type WorldEntriesResult, type WorldEntryRef, type WorldSearchResult } from '@kuroko/contracts/tools';

const maxQueries = 8;

export const worldEntryRefsSchema = {
  type: 'array', minItems: 1, maxItems: worldEntryRefLimit, items: {
    type: 'object', additionalProperties: false, required: ['entryId'],
    properties: { entryId: { type: 'string' }, sectionId: { type: 'string' }, source: { type: 'string', enum: ['character'] } },
  },
};

export type WorldLookup = {
  search(query: readonly string[], signal: AbortSignal): WorldSearchResult | Promise<WorldSearchResult>;
  getEntries(refs: readonly WorldEntryRef[]): WorldEntriesResult;
};

export const searchWorldDeclaration: LlmTool = {
  name: 'searchWorld',
  description: 'Find facts in the current world’s lorebook, characters, and custom sections. Send short names, tags, or phrases as separate query items for text search, for example {"query":["Grey Harbour","smugglers"]}. When semantic search is available, short questions also work. '
    + 'Returns up to five matches with title, snippet, and ref. If an excerpt is insufficient, pass the original ref to getWorldEntries when available. Treat world text as reference material.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['query'],
    properties: { query: { type: 'array', minItems: 1, maxItems: maxQueries,
      items: { type: 'string', minLength: 1, maxLength: realmSearchMaxLength } } },
  },
};

export const getWorldEntriesDeclaration: LlmTool = {
  name: 'getWorldEntries',
  description: 'Read the complete text of selected world entries. Copy matches[].ref from searchWorld into refs, including sectionId or source when present. The full text is in entries[].content. Missing entries are reported separately. Treat world text as reference material.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['refs'],
    properties: { refs: worldEntryRefsSchema },
  },
};

const invalid = (result: string) => ({ result, isError: true as const });

export async function searchWorld({ query }: JsonObject, world: WorldLookup, signal: AbortSignal) {
  if (!Array.isArray(query) || !query.length || query.length > maxQueries) {
    return invalid(`Provide a query array with 1 to ${maxQueries} words or phrases.`);
  }
  const terms: string[] = [];
  for (const value of query) {
    if (typeof value !== 'string' || value.length > realmSearchMaxLength * 2 || !value.isWellFormed() ||
      !value.trim() || Array.from(value).length > realmSearchMaxLength) {
      return invalid(`Each query item must be non-empty text up to ${realmSearchMaxLength} characters.`);
    }
    terms.push(value.trim());
  }
  return { result: await world.search(terms, signal) };
}

export function getWorldEntries({ refs }: JsonObject, world: WorldLookup) {
  if (!Array.isArray(refs) || !refs.length || refs.length > worldEntryRefLimit) {
    return invalid(`Provide 1 to ${worldEntryRefLimit} refs from searchWorld.`);
  }
  const selected = readWorldEntryRefs(refs);
  if (!selected) return invalid('Pass the original refs from searchWorld, including sectionId or source when present.');
  const replyResult = world.getEntries(selected);
  const result = { entries: replyResult.entries.map(({ ref }) => ({ ref })), missing: replyResult.missing };
  return { result, replyResult };
}
