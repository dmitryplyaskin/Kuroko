import { Accordion, ActionIcon, Button, Checkbox, Menu, Modal, NativeSelect, Pagination, TagsInput, Textarea, TextInput } from '@mantine/core';
import { PromptTextarea } from '../../shared/prompt-templates/TemplateHelp';
import { personaDescriptionLimit, personaNameLimit } from '@kuroko/contracts/personas';
import { resolveRealmContext } from '@kuroko/contracts/realmContext';
import {
  isRealmOrder, orderedRealmRecords, realmMaxOrder, realmPlayerRoleModes, realmSearchKey, type Realm, type RealmEntry,
  type RealmPlayerRole, type RealmSectionEntryRef, type RealmStart,
} from '@kuroko/contracts/realms';
import { ArrowDown, ArrowUp, ChevronDown, Copy, Ellipsis, Plus, Trash2 } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { copyRealmRecord, newRealmId } from './model';
import { AvatarEditor } from './RealmAvatar';
import { RecordLabel, RecordSearch, recordMatches, type EditableRealmEntry, type RealmRecord } from './RealmRecords';
import classes from './Realms.module.css';

type ChangeRecords<T> = (items: T[], removed?: boolean) => void;
const lorebookPageSizes = [10, 20, 50, 100];
const defaultLorebookPageSize = 20;

function recordPageOffset(index: number, pageSize: number) {
  return Math.floor(Math.max(0, index) / pageSize) * pageSize;
}

export function RecordEditor<T extends RealmRecord>({ items, addLabel, emptyLabel, invalidIndex, portrait = false, canCopy = false, paginationLabel, makeItem, onChange, fields }: {
  items: T[];
  addLabel: string;
  emptyLabel: string;
  invalidIndex?: number;
  portrait?: boolean;
  canCopy?: boolean;
  paginationLabel?: string;
  makeItem: () => T;
  onChange: ChangeRecords<T>;
  fields: (item: T, change: (patch: Partial<T>) => void) => ReactNode;
}) {
  const { t, number } = useI18n();
  const focusNew = useRef<string | null>(null);
  const focusMove = useRef<{ id: string; step: -1 | 1 } | null>(null);
  const focusPageStart = useRef(false);
  const firstRecord = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const recordToDelete = deleteId ? items.find(({ id }) => id === deleteId) : undefined;
  const group = useId();
  const invalidItem = invalidIndex === undefined ? undefined : items[invalidIndex]?.id;
  const ordered = useMemo(() => orderedRealmRecords(items).map((position, index) => ({ ...position, index })), [items]);
  const [selection, setSelection] = useState<{ open: string[]; query: string; offset: number; pageSize: number; invalidItem?: string }>(() => ({
    open: invalidItem ? [invalidItem] : [], query: '', invalidItem, pageSize: defaultLorebookPageSize,
    offset: paginationLabel && invalidItem
      ? recordPageOffset(ordered.findIndex(({ record }) => record.id === invalidItem), defaultLorebookPageSize) : 0,
  }));
  const { open, query, pageSize } = selection;
  const openIds = useMemo(() => new Set(open), [open]);
  const setOpen = (ids: string[]) => setSelection((current) => ({ ...current, open: ids }));
  const search = realmSearchKey(query.trim());
  const matching = useMemo(() => search
    ? ordered.filter(({ record }) => openIds.has(record.id) || recordMatches(record, search)) : ordered, [ordered, openIds, search]);
  const offset = paginationLabel ? Math.min(selection.offset, recordPageOffset(matching.length - 1, pageSize)) : 0;
  const visible = paginationLabel ? matching.slice(offset, offset + pageSize) : matching;

  if (selection.invalidItem !== invalidItem) {
    setSelection({
      ...selection,
      open: invalidItem && !openIds.has(invalidItem) ? [...open, invalidItem] : open,
      query: invalidItem ? '' : query, invalidItem,
      offset: paginationLabel && invalidItem ? recordPageOffset(ordered.findIndex(({ record }) => record.id === invalidItem), pageSize) : offset,
    });
  } else if (selection.offset !== offset) {
    setSelection({ ...selection, offset });
  }

  useLayoutEffect(() => {
    if (!focusPageStart.current) return;
    focusPageStart.current = false;
    firstRecord.current?.focus({ preventScroll: true });
    firstRecord.current?.scrollIntoView({ block: 'center' });
  }, [offset]);

  useLayoutEffect(() => {
    const move = focusMove.current;
    if (!move) return;
    focusMove.current = null;
    const fields = document.getElementById(`${group}-${move.id}`);
    const button = fields?.querySelector<HTMLButtonElement>(`[data-move-step="${move.step}"]`);
    button?.focus({ preventScroll: true });
    button?.scrollIntoView({ block: 'nearest' });
  }, [group, items]);

  useEffect(() => {
    const id = focusNew.current;
    if (id && open.includes(id)) {
      focusNew.current = null;
      const title = document.getElementById(`${group}-${id}`)?.querySelector<HTMLInputElement>('input:not([type]), input[type=text]');
      title?.focus();
      title?.select();
    }
  }, [group, open]);

  function changeSearch(query: string) {
    const search = realmSearchKey(query.trim());
    const matching = new Set(items.filter((item) => recordMatches(item, search)).map(({ id }) => id));
    setSelection((current) => ({ ...current, query, offset: 0, open: current.open.filter((id) => matching.has(id)) }));
  }

  function changePage(page: number) {
    const nextOffset = (page - 1) * pageSize;
    if (offset === nextOffset) return;
    focusPageStart.current = true;
    setSelection((current) => ({ ...current, offset: nextOffset }));
  }

  function changePageSize(pageSize: number) {
    if (!lorebookPageSizes.includes(pageSize)) return;
    setSelection((current) => ({ ...current, pageSize, offset: recordPageOffset(offset, pageSize) }));
  }

  function add() {
    const item = { ...makeItem(), order: Math.min((ordered.at(-1)?.order ?? 0) + 1, realmMaxOrder) };
    focusNew.current = item.id;
    onChange([...items, item]);
    setSelection((current) => ({ ...current, open: [...current.open, item.id], query: '',
      offset: paginationLabel ? recordPageOffset(items.length, pageSize) : 0 }));
  }

  function duplicate(id: string, title: string, position: number) {
    const result = copyRealmRecord(items, id, t('realms.copyRecordTitle', { title }));
    if (!result) return;

    focusNew.current = result.copy.id;
    onChange(result.records);
    setSelection((current) => ({ ...current, open: [...current.open, result.copy.id],
      offset: paginationLabel ? recordPageOffset(offset + position + 1, pageSize) : 0 }));
  }

  function move(index: number, step: -1 | 1, keepFocus = false) {
    const source = ordered[index];
    const target = ordered[index + step];
    if (search || !source || !target) return;
    const next = ordered.map(({ record, order }) => record.order === order ? record : { ...record, order });
    next[index] = { ...target.record, order: source.order };
    next[index + step] = { ...source.record, order: target.order };
    if (keepFocus) focusMove.current = { id: source.record.id, step };
    onChange(next);
    if (paginationLabel && recordPageOffset(index + step, pageSize) !== offset) {
      setSelection((current) => ({ ...current, offset: recordPageOffset(index + step, pageSize) }));
    }
  }

  function confirmDelete() {
    if (!recordToDelete) return;
    onChange(items.filter(({ id }) => id !== recordToDelete.id), true);
    setOpen(open.filter((id) => id !== recordToDelete.id));
    setDeleteId(null);
  }

  return (
    <div className={classes['realms-record-editor']}>
      <div className={classes['realms-record-toolbar']}>
        {items.length > 0 && <RecordSearch value={query} onChange={changeSearch} />}
        <div className={classes['realms-actions']}>
          <Button ref={addButton} type="button" variant="default" onClick={add} leftSection={<Plus size={16} aria-hidden="true" />}>{addLabel}</Button>
        </div>
      </div>
      {search && visible.length > 0 && items.length > 1 && <p className={classes['realms-muted']}>{t('realms.clearSearchToMove')}</p>}
      {visible.length === 0 ? <p className={classes['realms-muted']}>{items.length ? t('realms.noSectionResults') : emptyLabel}</p> : (
        <Accordion multiple value={open} onChange={setOpen} transitionDuration={0}
          chevron={<ChevronDown size={16} aria-hidden="true" />} classNames={{
            item: classes['realms-record-item'], control: classes['realms-record-control'], label: classes['realms-record-control-label'],
            chevron: classes['realms-record-chevron'], content: classes['realms-record-content'],
          }}>
          {visible.map(({ record: item, order, index }, position) => {
            const expanded = openIds.has(item.id);
            const title = item.title.trim() || t('realms.untitled');
            const orderLabel = t('content' in item ? 'realms.contextOrder' : 'realms.listOrder');
            const canMoveUp = !search && index > 0;
            const canMoveDown = !search && index < ordered.length - 1;
            const change = (patch: Partial<T>) => onChange(items.map((record) => record.id === item.id ? { ...record, ...patch } : record));
            return (
              <Accordion.Item key={item.id} value={item.id}>
                <div className={classes['realms-record-summary']} data-open={expanded || undefined}>
                  <Accordion.Control ref={position === 0 ? firstRecord : undefined}>
                    <span className={classes['realms-ordered-label']}>
                      <span className={classes['realms-order-number']} title={orderLabel} aria-hidden="true">{number.format(order)}</span>
                      <RecordLabel record={item} portrait={portrait} />
                    </span>
                  </Accordion.Control>
                  {(canCopy || items.length > 1) && <Menu position="bottom-end" shadow="sm">
                    <Menu.Target>
                      <button type="button" className={['icon-button', classes['realms-record-menu']].join(' ')}
                        aria-label={t('realms.recordActions', { title })} title={t('realms.recordActions', { title })}>
                        <Ellipsis size={18} aria-hidden="true" />
                      </button>
                    </Menu.Target>
                    <Menu.Dropdown aria-label={t('realms.recordActions', { title })}>
                      {canCopy && <Menu.Item leftSection={<Copy size={16} aria-hidden="true" />} onClick={() => duplicate(item.id, title, position)}>
                        {t('realms.copyRecord')}
                      </Menu.Item>}
                      {items.length > 1 && <>
                        {canCopy && <Menu.Divider />}
                        <Menu.Item leftSection={<ArrowUp size={16} aria-hidden="true" />} disabled={!canMoveUp}
                          onClick={() => move(index, -1)}>{t('realms.moveUp')}</Menu.Item>
                        <Menu.Item leftSection={<ArrowDown size={16} aria-hidden="true" />} disabled={!canMoveDown}
                          onClick={() => move(index, 1)}>{t('realms.moveDown')}</Menu.Item>
                      </>}
                    </Menu.Dropdown>
                  </Menu>}
                </div>
                <Accordion.Panel>
                  {expanded && <div className={classes['realms-record-fields']} id={`${group}-${item.id}`}>
                    <div className={classes['realms-order-controls']}>
                      <TextInput key={order} className={classes['realms-order-field']} type="number" min={1} max={realmMaxOrder} step={1}
                        label={orderLabel} description={t('realms.orderHelp')} defaultValue={order}
                        onBlur={({ currentTarget }) => {
                          const next = currentTarget.valueAsNumber;
                          if (!isRealmOrder(next)) currentTarget.value = String(order);
                          else if (next !== order) change({ order: next } as Partial<T>);
                        }} onKeyDown={(event) => {
                          if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
                        }} />
                      <ActionIcon.Group aria-label={orderLabel}>
                        <ActionIcon type="button" variant="default" size={44} data-move-step={-1}
                          aria-disabled={!canMoveUp} data-disabled={!canMoveUp} tabIndex={canMoveUp ? undefined : -1}
                          aria-label={t('realms.moveUp')} title={t('realms.moveUp')} onClick={() => move(index, -1, true)}>
                          <ArrowUp size={16} aria-hidden="true" />
                        </ActionIcon>
                        <ActionIcon type="button" variant="default" size={44} data-move-step={1}
                          aria-disabled={!canMoveDown} data-disabled={!canMoveDown} tabIndex={canMoveDown ? undefined : -1}
                          aria-label={t('realms.moveDown')} title={t('realms.moveDown')} onClick={() => move(index, 1, true)}>
                          <ArrowDown size={16} aria-hidden="true" />
                        </ActionIcon>
                      </ActionIcon.Group>
                    </div>
                    {fields(item, change)}
                    <Button type="button" variant="subtle" color="red" className={classes['realms-remove-record']}
                      leftSection={<Trash2 size={16} aria-hidden="true" />}
                      onClick={(event) => {
                        deleteButton.current = event.currentTarget;
                        setDeleteId(item.id);
                      }}>{t('common.delete')}</Button>
                  </div>}
                </Accordion.Panel>
              </Accordion.Item>
            );
          })}
        </Accordion>
      )}
      {paginationLabel && items.length > 0 && (
        <div className={classes['realms-record-pagination']}>
          {matching.length > pageSize && <nav aria-label={paginationLabel}>
            <Pagination total={Math.ceil(matching.length / pageSize)} value={offset / pageSize + 1}
              onChange={changePage} size={32} gap={4} siblings={0}
              classNames={{ control: classes['realms-pagination-button'], dots: classes['realms-pagination-dots'] }}
              getControlProps={(control) => ({ type: 'button', 'aria-label': t(control === 'previous' ? 'library.previous' : 'library.next') })}
              getItemProps={(page) => ({ type: 'button', 'aria-label': t('realms.lorebookPage', { page: number.format(page) }), children: number.format(page) })} />
          </nav>}
          <div className={classes['realms-pagination-settings']}>
            {visible.length > 0 && <p aria-live="polite">{t('library.range', {
              start: number.format(offset + 1), end: number.format(offset + visible.length), total: number.format(matching.length),
            })}</p>}
            <div className={classes['realms-pagination-size']}>
              <label htmlFor={`${group}-page-size`}>{t('realms.lorebookPageSize')}</label>
              <NativeSelect id={`${group}-page-size`} size="xs" value={String(pageSize)}
                classNames={{ input: classes['realms-pagination-select'] }}
                data={lorebookPageSizes.map((size) => ({ value: String(size), label: number.format(size) }))}
                onChange={(event) => changePageSize(Number(event.currentTarget.value))} />
            </div>
          </div>
        </div>
      )}
      <Modal opened={Boolean(recordToDelete)} onClose={() => setDeleteId(null)} title={t('realms.deleteRecordTitle')}
        closeButtonProps={{ 'aria-label': t('common.close') }} returnFocus={false} onExitTransitionEnd={() => {
          const trigger = deleteButton.current;
          (trigger?.isConnected ? trigger : firstRecord.current ?? addButton.current)?.focus({ preventScroll: true });
        }}>
        {recordToDelete && <p className={classes['realms-delete-record-description']}>
          {t('realms.deleteRecordBody', { title: recordToDelete.title.trim() || t('realms.untitled') })}
        </p>}
        <div className={classes['realms-modal-actions']}>
          <Button type="button" variant="default" data-autofocus onClick={() => setDeleteId(null)}>{t('common.cancel')}</Button>
          <Button type="button" color="red" onClick={confirmDelete}>{t('common.delete')}</Button>
        </div>
      </Modal>
    </div>
  );
}

export function EntriesEditor({ entries, kind, invalidIndex, paginationLabel, onChange }: {
  entries: EditableRealmEntry[];
  kind: 'character' | 'entry';
  invalidIndex?: number;
  paginationLabel?: string;
  onChange: ChangeRecords<EditableRealmEntry>;
}) {
  const { t } = useI18n();
  return (
    <RecordEditor<EditableRealmEntry> items={entries} portrait={kind === 'character'} canCopy={kind === 'entry'}
      addLabel={t(`realms.add.${kind}`)} emptyLabel={t('realms.empty.entries')}
      makeItem={() => ({ id: newRealmId(), title: '', content: '' })} invalidIndex={invalidIndex} paginationLabel={paginationLabel} onChange={onChange}
      fields={(entry, change) => (
        <>
          <TextInput label={t(`realms.title.${kind}`)} required value={entry.title}
            onChange={(event) => change({ title: event.currentTarget.value })} />
          {kind === 'character' ? <>
            <AvatarEditor value={entry.avatar} characterId={entry.id} />
            <PromptTextarea scope="world" label={t('realms.characterSummary')} autosize minRows={5} maxRows={16} value={entry.summary ?? ''}
              onChange={(event) => change({ summary: event.currentTarget.value || undefined })} />
          </> : <TagsInput label={t('realms.tags')} description={t('realms.entryTagsHelp')} splitChars={[]} value={entry.tags ?? []}
            onChange={(tags) => change({ tags: tags.length ? tags : undefined })} />}
          <PromptTextarea scope="world" label={t(kind === 'character' ? 'realms.characterContent' : 'realms.content')} required autosize
            minRows={kind === 'character' ? 12 : 6} maxRows={28} value={entry.content}
            onChange={(event) => change({ content: event.currentTarget.value })} />
        </>
      )} />
  );
}

function toggleId(ids: string[], id: string, checked: boolean) {
  return checked ? [...ids, id] : ids.filter((entry) => entry !== id);
}

function ReferencePicker({ label, entries, ids, onChange }: {
  label: string;
  entries: RealmEntry[];
  ids: string[];
  onChange: (ids: string[]) => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const selected = new Set(ids);
  const search = realmSearchKey(query.trim());
  const visible = orderedRealmRecords(entries).map(({ record }) => record).filter((entry) => recordMatches(entry, search));
  return entries.length > 0 && <fieldset className={classes['realms-reference-group']}>
    <legend>{label}</legend>
    {entries.length > 6 && <RecordSearch value={query} onChange={setQuery} label={t('realms.findInPart', { title: label })} />}
    <div className={classes['realms-reference-options']}>
      {visible.map((entry) => <Checkbox key={entry.id} label={entry.title.trim() || t('realms.untitled')}
        color="var(--kr-accent)" iconColor="var(--kr-accent-text)"
        checked={selected.has(entry.id)} onChange={(event) => onChange(toggleId(ids, entry.id, event.currentTarget.checked))} />)}
      {!visible.length && <p className={classes['realms-muted']}>{t('realms.noSectionResults')}</p>}
    </div>
  </fieldset>;
}

export function PlayerRoleFields({ role, onChange }: { role: RealmPlayerRole; onChange: (patch: Partial<RealmPlayerRole>) => void }) {
  const { t } = useI18n();
  return <>
    <TextInput label={t('realms.playerRole.title')} value={role.title} maxLength={personaNameLimit} required
      onChange={(event) => onChange({ title: event.currentTarget.value })} />
    <TextInput label={t('realms.playerRole.name')} description={t('realms.playerRole.nameHelp')}
      value={role.name ?? ''} maxLength={personaNameLimit}
      onChange={(event) => onChange({ name: event.currentTarget.value || undefined })} />
    <NativeSelect label={t('realms.playerRole.descriptionMode')} value={role.descriptionMode}
      data={realmPlayerRoleModes.map((value) => ({ value, label: t(`realms.playerRole.${value}`) }))}
      onChange={(event) => {
        const descriptionMode = realmPlayerRoleModes.find((mode) => mode === event.currentTarget.value);
        if (descriptionMode) onChange({ descriptionMode });
      }} />
    <Textarea label={t('realms.playerRole.description')} value={role.description ?? ''}
      maxLength={personaDescriptionLimit} autosize minRows={4} maxRows={16} dir="auto"
      onChange={(event) => onChange({ description: event.currentTarget.value || undefined })} />
  </>;
}

export function StartFields({ realm, start, onChange }: {
  realm: Realm;
  start: RealmStart;
  onChange: (patch: Partial<RealmStart>) => void;
}) {
  const { t, number } = useI18n();
  const characters = realm.characters ?? [];
  const lorebook = realm.lorebook ?? [];
  const sections = (realm.sections ?? []).filter((section) => section.entries.length);
  const roles = orderedRealmRecords(realm.playerRoles ?? []);
  const refs = start.sectionEntries ?? [];
  const context = resolveRealmContext(realm, start);

  function changeSectionRefs(sectionId: string, ids: string[]) {
    const next: RealmSectionEntryRef[] = refs.filter((ref) => ref.sectionId !== sectionId);
    onChange({ sectionEntries: [...next, ...ids.map((entryId) => ({ sectionId, entryId }))] });
  }

  return (
    <>
      <TextInput label={t('realms.title.start')} required value={start.title}
        onChange={(event) => onChange({ title: event.currentTarget.value })} />
      <NativeSelect label={t('realms.startPlayerRole')} value={start.playerRoleId ?? ''}
        description={roles.length === 0 ? t('realms.playerRole.startHelp') : undefined}
        data={[{ value: '', label: t('realms.playerRole.own') }, ...roles.map(({ record }) => ({
          value: record.id, label: record.title.trim() || t('realms.untitled'),
        }))]}
        onChange={(event) => onChange({ playerRoleId: event.currentTarget.value || undefined })} />
      <PromptTextarea scope="world" label={t('realms.scenario')} description={t('realms.scenarioHelp')} autosize minRows={3} maxRows={12}
        value={start.scenario ?? ''} onChange={(event) => onChange({ scenario: event.currentTarget.value || undefined })} />
      <PromptTextarea scope="world" label={t('realms.greeting')} description={t('realms.greetingHelp')} autosize minRows={3} maxRows={12}
        value={start.greeting ?? ''} onChange={(event) => onChange({ greeting: event.currentTarget.value || undefined })} />
      <div className={classes['realms-reference-picker']}>
        <h3>{t('realms.startContext')}</h3>
        {context.entries.length > 0 && <div className={classes['realms-context-order']}>
          <h4>{t('realms.contextQueue')}</h4>
          <ol aria-label={t('realms.contextQueue')}>
            {context.entries.map((entry) => (
              <li key={JSON.stringify([entry.source, entry.source === 'section' ? entry.sectionId : null, entry.id])}>
                <span className={classes['realms-order-number']}>{number.format(entry.order)}</span>
                <span>{entry.title || t('realms.untitled')}</span>
                <span className={classes['realms-muted']}>{entry.source === 'section' ? entry.sectionTitle
                  : t(entry.source === 'character' ? 'realms.part.characters' : 'realms.part.lorebook')}</span>
              </li>
            ))}
          </ol>
        </div>}
        {characters.length === 0 && lorebook.length === 0 && sections.length === 0 && <p className={classes['realms-muted']}>{t('realms.empty.context')}</p>}
        <ReferencePicker label={t('realms.part.characters')} entries={characters} ids={start.characterIds ?? []}
          onChange={(characterIds) => onChange({ characterIds })} />
        <ReferencePicker label={t('realms.part.lorebook')} entries={lorebook} ids={start.loreEntryIds ?? []}
          onChange={(loreEntryIds) => onChange({ loreEntryIds })} />
        {sections.map((section) => <ReferencePicker key={section.id} label={section.title} entries={section.entries}
          ids={refs.filter(({ sectionId }) => sectionId === section.id).map(({ entryId }) => entryId)}
          onChange={(ids) => changeSectionRefs(section.id, ids)} />)}
      </div>
    </>
  );
}
