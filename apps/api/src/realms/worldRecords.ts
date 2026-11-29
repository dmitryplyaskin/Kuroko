import type { Realm, RealmEntry } from '@kuroko/contracts/realms';
import type { WorldEntryRef } from '@kuroko/contracts/tools';

export type WorldRecord = { ref: WorldEntryRef; entry: RealmEntry; sectionTitle?: string; summary?: string };

export function worldRecordKey({ source, sectionId, entryId }: WorldEntryRef) {
  return JSON.stringify([source ?? null, sectionId ?? null, entryId]);
}

export function* worldRecords(realm: Realm): Iterable<WorldRecord> {
  for (const entry of realm.lorebook ?? []) yield { ref: { entryId: entry.id }, entry };
  for (const { id: sectionId, title: sectionTitle, entries } of realm.sections ?? []) {
    for (const entry of entries) yield { ref: { entryId: entry.id, sectionId }, entry, sectionTitle };
  }
  for (const entry of realm.characters ?? []) yield { ref: { entryId: entry.id, source: 'character' }, entry, summary: entry.summary };
}
