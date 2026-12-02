import { readAvatar as readRealmAvatar } from './avatar';
import { instructionPresetTextLimit, isWorldBinding, readInstructionContent, readInstructionText, type InstructionContent } from './instructions';
import { personaDescriptionLimit } from './personas';
import { readPresetName } from './presets';
import { readVariables, type Variable as RealmVariable } from './variables';

export { avatarMaxLength as realmAvatarMaxLength, readAvatar as readRealmAvatar } from './avatar';
export { isVariableName as isRealmVariableName, isVariableValue as isRealmVariableValue,
  variableLimit as realmVariableLimit, variableValueLimit as realmVariableValueLimit, type Variable as RealmVariable } from './variables';

export const realmSpecVersion = '0.1.0';

type RealmTextRecord = { id: string; title: string; content: string; order?: number };
export type RealmEntry = RealmTextRecord & { tags?: string[] };
export type RealmCharacter = RealmTextRecord & { summary?: string; avatar?: string };
export type RealmSection = { id: string; title: string; entries: RealmEntry[] };
export type RealmSectionEntryRef = { sectionId: string; entryId: string };
export const realmPlayerRoleModes = ['append', 'replace'] as const;
export const realmInstructionModes = ['append', 'replace'] as const;
export type RealmInstructionPreset = InstructionContent & { id?: string; name: string };
export type RealmInstructions = {
  mode: typeof realmInstructionModes[number];
  preset?: RealmInstructionPreset;
  text?: string;
};
export type RealmPlayerRole = {
  id: string;
  title: string;
  order?: number;
  name?: string;
  description?: string;
  descriptionMode: typeof realmPlayerRoleModes[number];
};
export type RealmStart = {
  id: string;
  title: string;
  order?: number;
  scenario?: string;
  greeting?: string;
  playerRoleId?: string;
  characterIds?: string[];
  loreEntryIds?: string[];
  sectionEntries?: RealmSectionEntryRef[];
};
export type Realm = {
  specVersion: typeof realmSpecVersion;
  id: string;
  title: string;
  base: string;
  description?: string;
  author?: string;
  version?: string;
  authorNotes?: string;
  tags?: string[];
  avatar?: string;
  characters?: RealmCharacter[];
  lorebook?: RealmEntry[];
  sections?: RealmSection[];
  playerRoles?: RealmPlayerRole[];
  starts?: RealmStart[];
  variables?: RealmVariable[];
  instructions?: RealmInstructions;
};

export type SavedRealm = { id: string; revision: number; createdAt: number; updatedAt: number; favorite?: true; realm: Realm };
export type UpdateRealm = Pick<SavedRealm, 'revision' | 'realm'>;

export function realmDocumentsEqual(first: Realm, second: Realm): boolean {
  return equalJson(first, second);
}

function equalJson(first: unknown, second: unknown): boolean {
  if (first === second) return true;
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object') return false;
  if (Array.isArray(first) || Array.isArray(second)) {
    return Array.isArray(first) && Array.isArray(second) && first.length === second.length &&
      first.every((value, index) => equalJson(value, second[index]));
  }
  const left = Object.entries(first).filter(([, value]) => value !== undefined);
  const right = Object.keys(second).filter((key) => (second as Record<string, unknown>)[key] !== undefined);
  return left.length === right.length && left.every(([key, value]) =>
    Object.hasOwn(second, key) && equalJson(value, (second as Record<string, unknown>)[key]));
}
export type RealmSummary = Pick<SavedRealm, 'id' | 'createdAt' | 'updatedAt' | 'favorite'> & {
  title: string;
  excerpt: string;
  characters: number;
  starts: number;
  tags?: string[];
  hasAvatar?: true;
};
export const realmSorts = ['updated', 'created', 'title-asc', 'title-desc'] as const;
export type RealmSort = typeof realmSorts[number];
export const realmStartsFilters = ['any', 'with', 'without'] as const;
export type RealmStartsFilter = typeof realmStartsFilters[number];
export type RealmFilters = { author: string; tags: readonly string[]; starts: RealmStartsFilter; favorites: boolean };
export const defaultRealmFilters: RealmFilters = { author: '', tags: [], starts: 'any', favorites: false };
export type RealmFilterOption = { value: string; label: string };
export type RealmFilterOptions = { authors: RealmFilterOption[]; tags: RealmFilterOption[] };
export type RealmFavorite = { id: string; favorite: boolean };
export type RealmListQuery = { q: string; sort: RealmSort; limit: number; offset: number; filters: RealmFilters };
export type RealmList = { items: RealmSummary[]; total: number };
export const realmSearchMaxLength = 200;
export const realmPageSize = 24;
export const realmRequestByteLimit = 8 * 1024 * 1024;
export const realmMaxOrder = 999_999;

export function isRealmOrder(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= realmMaxOrder;
}

export function orderedRealmRecords<T extends { order?: number }>(records: readonly T[]) {
  return records.map((record, index) => ({ record, order: record.order ?? index + 1 }))
    .sort((a, b) => a.order - b.order);
}

export function realmSearchKey(text: string) {
  return text.normalize('NFKC').toLowerCase();
}


type RealmIssue = {
  code: 'realm_invalid' | 'realm_duplicate_id' | 'realm_reference_missing' | 'realm_variable_name_invalid' | 'realm_variable_value_invalid';
  field: string;
};

function objectWithKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key));
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.isWellFormed();
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText) && new Set(value).size === value.length;
}

function isEntry(value: unknown): value is RealmEntry {
  return objectWithKeys(value, ['id', 'title', 'content', 'order', 'tags']) &&
    isText(value.id) && isText(value.title) && isText(value.content) &&
    (value.tags === undefined || isIdList(value.tags)) &&
    (value.order === undefined || isRealmOrder(value.order));
}

function isCharacter(value: unknown): value is RealmCharacter {
  return objectWithKeys(value, ['id', 'title', 'content', 'order', 'summary', 'avatar']) &&
    isText(value.id) && isText(value.title) && isText(value.content) &&
    (value.order === undefined || isRealmOrder(value.order)) &&
    (value.summary === undefined || isText(value.summary)) &&
    (value.avatar === undefined || readRealmAvatar(value.avatar) !== undefined);
}

function isSection(value: unknown): value is Omit<RealmSection, 'entries'> & { entries: unknown[] } {
  return objectWithKeys(value, ['id', 'title', 'entries']) &&
    isText(value.id) && isText(value.title) && Array.isArray(value.entries);
}

function isSectionEntryRef(value: unknown): value is RealmSectionEntryRef {
  return objectWithKeys(value, ['sectionId', 'entryId']) && isText(value.sectionId) && isText(value.entryId);
}

function isStart(value: unknown): value is RealmStart {
  return objectWithKeys(value, ['id', 'title', 'order', 'scenario', 'greeting', 'playerRoleId', 'characterIds', 'loreEntryIds', 'sectionEntries']) &&
    isText(value.id) && isText(value.title) &&
    (value.order === undefined || isRealmOrder(value.order)) &&
    (isText(value.scenario) || isText(value.greeting)) &&
    (value.scenario === undefined || isText(value.scenario)) &&
    (value.greeting === undefined || isText(value.greeting)) &&
    (value.playerRoleId === undefined || isText(value.playerRoleId)) &&
    (value.characterIds === undefined || isIdList(value.characterIds)) &&
    (value.loreEntryIds === undefined || isIdList(value.loreEntryIds)) &&
    (value.sectionEntries === undefined || (Array.isArray(value.sectionEntries) && value.sectionEntries.every(isSectionEntryRef)));
}

function isPlayerRole(value: unknown): value is RealmPlayerRole {
  return objectWithKeys(value, ['id', 'title', 'order', 'name', 'description', 'descriptionMode']) &&
    isText(value.id) && readPresetName(value.title) !== undefined &&
    (value.order === undefined || isRealmOrder(value.order)) &&
    (value.name === undefined || readPresetName(value.name) !== undefined) &&
    (value.description === undefined || (isText(value.description) && Boolean(value.description.trim()) &&
      value.description.length <= personaDescriptionLimit && !value.description.includes('\0'))) &&
    realmPlayerRoleModes.some((mode) => mode === value.descriptionMode);
}

function checkCollection<T extends { id: string }>(value: unknown, field: string, check: (item: unknown) => item is T): RealmIssue | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) return { code: 'realm_invalid', field };
  const ids = new Set<string>();
  for (const [index, item] of value.entries()) {
    if (!check(item)) return { code: 'realm_invalid', field: `${field}/${index}` };
    if (ids.has(item.id)) return { code: 'realm_duplicate_id', field: `${field}/${index}/id` };
    ids.add(item.id);
  }
}

function checkVariables(value: unknown): RealmIssue | undefined {
  if (value === undefined) return;
  const result = readVariables(value, true);
  if ('field' in result) return { field: result.field, code: result.field === '/variables' ? 'realm_invalid'
    : result.field.endsWith('/name') ? 'realm_variable_name_invalid' : 'realm_variable_value_invalid' };
}

function checkInstructions(value: unknown): RealmIssue | undefined {
  if (value === undefined) return;
  if (!objectWithKeys(value, ['mode', 'preset', 'text']) || !realmInstructionModes.some((mode) => mode === value.mode) ||
    (value.preset === undefined && value.text === undefined)) return { code: 'realm_invalid', field: '/instructions' };
  if (value.text !== undefined && !readInstructionText(value.text)) return { code: 'realm_invalid', field: '/instructions/text' };
  const { preset } = value;
  if (preset !== undefined) {
    const invalid = { code: 'realm_invalid', field: '/instructions/preset' } as const;
    if (!objectWithKeys(preset, ['id', 'name', 'text', 'sections']) || !readPresetName(preset.name) || typeof preset.text !== 'string' ||
      (preset.id !== undefined && (typeof preset.id !== 'string' || !isWorldBinding(preset.id)))) return invalid;
    if (preset.sections === undefined ? !readInstructionText(preset.text, instructionPresetTextLimit)
      : readInstructionContent(preset)?.text !== preset.text) return invalid;
  }
}

export function readRealm(value: unknown): { realm: Realm } | RealmIssue {
  if (!objectWithKeys(value, [
    'specVersion', 'id', 'title', 'base', 'description', 'author', 'version', 'authorNotes', 'tags', 'avatar',
    'characters', 'lorebook', 'sections', 'playerRoles', 'starts', 'variables', 'instructions',
  ])) {
    return { code: 'realm_invalid', field: '' };
  }
  if (value.specVersion !== realmSpecVersion) return { code: 'realm_invalid', field: '/specVersion' };
  for (const key of ['id', 'title', 'base'] as const) {
    if (!isText(value[key])) return { code: 'realm_invalid', field: `/${key}` };
  }
  for (const key of ['description', 'author', 'version', 'authorNotes'] as const) {
    if (value[key] !== undefined && !isText(value[key])) return { code: 'realm_invalid', field: `/${key}` };
  }
  if (value.tags !== undefined && !isIdList(value.tags)) return { code: 'realm_invalid', field: '/tags' };
  if (value.avatar !== undefined && !readRealmAvatar(value.avatar)) return { code: 'realm_invalid', field: '/avatar' };
  const issue = checkCollection(value.characters, '/characters', isCharacter) ??
    checkCollection(value.lorebook, '/lorebook', isEntry) ?? checkCollection(value.sections, '/sections', isSection) ??
    checkCollection(value.playerRoles, '/playerRoles', isPlayerRole) ??
    checkCollection(value.starts, '/starts', isStart) ?? checkVariables(value.variables) ?? checkInstructions(value.instructions);
  if (issue) return issue;
  const realm = value as Realm;
  for (const [index, section] of (realm.sections ?? []).entries()) {
    const invalid = checkCollection(section.entries, `/sections/${index}/entries`, isEntry);
    if (invalid) return invalid;
  }
  return checkReferences(realm) ?? { realm };
}

function checkReferences(realm: Realm): RealmIssue | undefined {
  const characters = new Set(realm.characters?.map(({ id }) => id));
  const lorebook = new Set(realm.lorebook?.map(({ id }) => id));
  const sections = new Map(realm.sections?.map(({ id, entries }) => [id, new Set(entries.map((entry) => entry.id))]));
  const roles = new Set(realm.playerRoles?.map(({ id }) => id));
  for (const [index, start] of (realm.starts ?? []).entries()) {
    const field = `/starts/${index}`;
    if (start.playerRoleId && !roles.has(start.playerRoleId)) return { code: 'realm_reference_missing', field: `${field}/playerRoleId` };
    if (start.characterIds?.some((id) => !characters.has(id))) return { code: 'realm_reference_missing', field: `${field}/characterIds` };
    if (start.loreEntryIds?.some((id) => !lorebook.has(id))) return { code: 'realm_reference_missing', field: `${field}/loreEntryIds` };
    const seen = new Set<string>();
    for (const [refIndex, { sectionId, entryId }] of (start.sectionEntries ?? []).entries()) {
      const refField = `${field}/sectionEntries/${refIndex}`;
      if (!sections.get(sectionId)?.has(entryId)) return { code: 'realm_reference_missing', field: refField };
      const key = JSON.stringify([sectionId, entryId]);
      if (seen.has(key)) return { code: 'realm_duplicate_id', field: refField };
      seen.add(key);
    }
  }
}
