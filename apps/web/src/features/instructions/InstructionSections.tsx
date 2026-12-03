import { DndContext, DragOverlay, PointerSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors } from '@dnd-kit/core';
import { enabledInstructionBlocks, instructionPresetTextLimit, type InstructionGroup, type InstructionSection } from '@kuroko/contracts/instructions';
import { presetNameLimit, readPresetName } from '@kuroko/contracts/presets';
import { ActionIcon, Button, Group, Modal, NativeSelect, Switch, TextInput, Tooltip, UnstyledButton } from '@mantine/core';
import { ArrowDown, ArrowUp, ChevronDown, Copy, FileText, Folder, GripVertical, Pencil, Plus, Trash2 } from 'lucide-react';
import { useRef, useState, type ReactNode, type Ref } from 'react';
import { UiSlot } from '../../modules/UiSlot';
import { newLocalId } from '../../shared/browser/id';
import { useI18n } from '../../shared/i18n/i18n';
import { PromptTextarea } from '../../shared/prompt-templates/TemplateHelp';
import type { InstructionSectionEdit, SectionDestination } from './editInstructionSections';
import classes from './Instructions.module.css';

type EditorProps = {
  presetId: string | null;
  sections: InstructionSection[];
  disabled: boolean;
  baseInput: Ref<HTMLTextAreaElement>;
  onEdit: (edit: InstructionSectionEdit) => void;
  draftHint: string;
};

export function InstructionSections({ presetId, sections, disabled, onEdit, baseInput, draftHint }: EditorProps) {
  const { t, number } = useI18n();
  const [openEditors, setOpenEditors] = useState<ReadonlySet<string>>(() => new Set(sections.length === 1 ? ['base'] : []));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [removing, setRemoving] = useState<InstructionSection>();
  const [dragged, setDragged] = useState<InstructionSection>();
  const [announcement, setAnnouncement] = useState('');
  const removeFocus = useRef<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const groups = sections.filter((section) => section.type === 'group');
  const count = number.format(enabledInstructionBlocks(sections).length);
  const total = number.format(sections.reduce((sum, section) => sum + (section.type === 'group' ? section.blocks.length : 1), 0));
  const nameOf = (section: InstructionSection) => section.type === 'base' ? t('instructions.base') : section.name || t('instructions.untitled');

  function showGroup(id: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      next.delete(id);
      return next;
    });
  }

  function add(type: 'block' | 'group', groupId?: string) {
    const id = newLocalId();
    const name = t(type === 'group' ? 'instructions.newGroup' : 'instructions.newBlock');
    onEdit({ kind: 'add', section: type === 'group' ? { id, type, name, enabled: true, blocks: [] }
      : { id, type, name, enabled: true, text: '' }, groupId });
    if (groupId) showGroup(groupId);
    setOpenEditors((previous) => new Set([...previous, id]));
    requestAnimationFrame(() => {
      const input = document.getElementById(`instruction-name-${id}`) as HTMLInputElement | null;
      input?.focus();
      input?.select();
    });
  }

  function move(section: InstructionSection, destination: SectionDestination) {
    onEdit({ kind: 'move', id: section.id, destination });
    if (destination.groupId) showGroup(destination.groupId);
    setAnnouncement(t('instructions.moved', { name: nameOf(section) }));
  }

  function copy(section: InstructionSection) {
    const copyId = newLocalId();
    const name = t('realms.copyRecordTitle', { title: nameOf(section) }).slice(0, presetNameLimit).toWellFormed().trimEnd();
    onEdit({ kind: 'copy', id: section.id, copyId, name });
    if (section.type === 'group' && collapsed.has(section.id)) {
      setCollapsed((previous) => new Set([...previous, copyId]));
    }
    setAnnouncement(t('instructions.copied', { name }));
    requestAnimationFrame(() => document.getElementById(`instruction-row-${copyId}`)?.focus());
  }

  function restoreRemoveFocus() {
    const id = removeFocus.current;
    removeFocus.current = null;
    if (id) (document.getElementById(id) ?? document.getElementById('instruction-add-block'))?.focus();
  }

  function remove(section: InstructionSection) {
    onEdit({ kind: 'remove', id: section.id });
    setRemoving(undefined);
    setOpenEditors((previous) => {
      const next = new Set(previous);
      next.delete(section.id);
      return next;
    });
  }

  function renderEntry(section: InstructionSection, index: number, group?: InstructionGroup) {
    const name = nameOf(section);
    const groupId = group?.id;
    const groupSection = section.type === 'group' ? section : undefined;
    const groupExpanded = Boolean(groupSection && !collapsed.has(section.id));
    const editing = openEditors.has(section.id) && (!groupSection || groupExpanded);
    const siblingCount = group?.blocks.length ?? sections.length;
    const up = index > 0 ? { groupId, index: index - 1 } : undefined;
    const down = index + 1 < siblingCount ? { groupId, index: index + 2 } : undefined;
    const toggleEditor = () => setOpenEditors((previous) => {
      const next = new Set(previous);
      if (!next.delete(section.id)) next.add(section.id);
      return next;
    });
    const editorId = `instruction-editor-${section.id}`;
    const childrenId = `instruction-children-${section.id}`;
    const removeLabel = t(groupSection ? 'instructions.dissolve' : 'instructions.deleteBlock');
    const groupLabel = t('instructions.groupSettings', { name });

    const fields = editing && <div className={groupSection ? `${classes.fields} ${classes.groupFields}` : classes.fields} id={editorId}>
      {section.type !== 'base' && <div className={classes.fieldRow}>
        <TextInput id={`instruction-name-${section.id}`} label={t('instructions.sectionName')}
          value={section.name} maxLength={presetNameLimit} readOnly={disabled}
          error={!readPresetName(section.name) ? t('error.preset_name_invalid') : undefined}
          onChange={(event) => onEdit({ kind: 'update', id: section.id, patch: { name: event.currentTarget.value } })} />
        {section.type === 'block' && groups.length > 0 && <NativeSelect id={`instruction-group-picker-${section.id}`}
          label={t('instructions.groupLabel')} value={groupId ?? ''} disabled={disabled}
          data={[{ value: '', label: t('instructions.noGroup') }, ...groups.map((entry) => ({ value: entry.id, label: nameOf(entry) }))]}
          onChange={({ currentTarget: { value } }) => {
            const destination = groups.find(({ id }) => id === value);
            move(section, { groupId: destination?.id, index: destination?.blocks.length ?? sections.length });
            requestAnimationFrame(() => document.getElementById(`instruction-group-picker-${section.id}`)?.focus());
          }} />}
      </div>}
      {section.type !== 'group' && <PromptTextarea scope="chat" label={t(section.type === 'base' ? 'instructions.text' : 'instructions.blockText')}
        ref={section.type === 'base' ? baseInput : undefined} value={section.text} readOnly={disabled}
        minRows={section.type === 'base' ? 5 : 3} autosize maxRows={20} maxLength={instructionPresetTextLimit} resize="vertical"
        onChange={(event) => onEdit({ kind: 'update', id: section.id, patch: { text: event.currentTarget.value } })} />}
      <UiSlot name="instructions.section" context={{ presetId, sectionId: section.id, kind: section.type,
        title: name, enabled: (section.type === 'base' || section.enabled) && (group?.enabled ?? true) }} />
    </div>;

    return <li key={section.id} className={groupSection ? classes.group : classes.entry} data-instruction-section={section.id}>
      <SectionRow section={section} name={name} index={index} parent={group} disabled={disabled} dragged={dragged}
        expanded={groupSection ? groupExpanded : editing} controls={groupSection ? childrenId : editorId}
        onToggle={groupSection ? () => {
          if (groupExpanded) setCollapsed((previous) => new Set([...previous, section.id]));
          else showGroup(section.id);
        } : toggleEditor}
        actions={<>
          {(up || down) && <ActionIcon.Group>
            {([{ destination: up, label: t('realms.moveUp'), Icon: ArrowUp },
              { destination: down, label: t('realms.moveDown'), Icon: ArrowDown }]).map(({ destination, label, Icon }) =>
              <Tooltip key={label} label={label}>
                <ActionIcon type="button" variant="subtle" className={classes.rowControl} aria-label={label}
                  aria-disabled={disabled || !destination} data-disabled={disabled || !destination || undefined}
                  tabIndex={disabled || !destination ? -1 : undefined}
                  onClick={() => { if (!disabled && destination) move(section, destination); }}>
                  <Icon size={16} aria-hidden="true" />
                </ActionIcon>
              </Tooltip>)}
          </ActionIcon.Group>}
          {groupSection && <Tooltip label={groupLabel}>
            <ActionIcon type="button" variant="subtle" className={classes.rowControl} disabled={disabled}
              aria-label={groupLabel} aria-expanded={editing} aria-controls={editing ? editorId : undefined} onClick={() => {
                if (groupExpanded) toggleEditor();
                else {
                  showGroup(section.id);
                  setOpenEditors((previous) => new Set([...previous, section.id]));
                }
              }}>
              <Pencil size={16} aria-hidden="true" />
            </ActionIcon>
          </Tooltip>}
          <Tooltip label={t('realms.copyRecord')}>
            <ActionIcon type="button" variant="subtle" className={classes.rowControl} disabled={disabled}
              aria-label={t('instructions.copySection', { name })} onClick={() => copy(section)}>
              <Copy size={16} aria-hidden="true" />
            </ActionIcon>
          </Tooltip>
          {section.type !== 'base' && <Tooltip label={removeLabel}>
            <ActionIcon type="button" variant="subtle" color="var(--kr-danger)" id={`instruction-remove-${section.id}`}
              aria-label={removeLabel} aria-haspopup="dialog" disabled={disabled}
              onClick={(event) => { removeFocus.current = event.currentTarget.id; setRemoving(section); }}>
              <Trash2 size={16} aria-hidden="true" />
            </ActionIcon>
          </Tooltip>}
        </>}
        onEnable={(enabled) => onEdit({ kind: 'update', id: section.id, patch: { enabled } })}
        onMove={(direction) => {
          const destination = direction === 'up' ? up : down;
          if (destination) move(section, destination);
        }} />
      {groupSection ? <div id={childrenId} hidden={!groupExpanded}>
        {groupExpanded && <>
          {fields}
          <div className={classes.children}>
            {groupSection.blocks.length > 0 && <ol className={classes.list} aria-label={name}>
              {groupSection.blocks.map((block, childIndex) => renderEntry(block, childIndex, groupSection))}
            </ol>}
            <Button type="button" variant="subtle" size="xs" className={classes.addButton} disabled={disabled}
              onClick={() => add('block', section.id)} leftSection={<Plus size={14} aria-hidden="true" />}>{t('instructions.addToGroup')}</Button>
          </div>
        </>}
      </div> : fields}
    </li>;
  }

  return <section className={classes.structure} aria-labelledby="instruction-structure-title">
    <header className={classes.structureHeading}>
      <h2 id="instruction-structure-title">{t('instructions.structure')}</h2>
      <output>{t('instructions.blockCount', { count, total })}</output>
    </header>
    <DndContext sensors={sensors} collisionDetection={pointerWithin}
      accessibility={{ announcements: { onDragStart: () => undefined, onDragOver: () => undefined,
        onDragEnd: () => undefined, onDragCancel: () => undefined } }}
      onDragStart={({ active }) => setDragged(active.data.current?.section)}
      onDragCancel={() => setDragged(undefined)}
      onDragEnd={({ active, over }) => {
        setDragged(undefined);
        const section: InstructionSection | undefined = active.data.current?.section;
        const destination: SectionDestination | undefined = over?.data.current?.destination;
        if (section && destination && !disabled) move(section, destination);
      }}>
      <ol className={classes.list}>{sections.map((section, index) => renderEntry(section, index))}</ol>
      <DragOverlay dropAnimation={null}>{dragged && <div className={classes.dragPreview} aria-hidden="true">
        <GripVertical size={16} />{nameOf(dragged)}
      </div>}</DragOverlay>
    </DndContext>
    <Group gap="xs" className={classes.addActions}>
      <Button type="button" id="instruction-add-block" variant="default" size="xs" className={classes.addButton} disabled={disabled} onClick={() => add('block')}
        leftSection={<Plus size={14} aria-hidden="true" />}>{t('instructions.addBlock')}</Button>
      <Button type="button" variant="default" size="xs" className={classes.addButton} disabled={disabled} onClick={() => add('group')}
        leftSection={<Plus size={14} aria-hidden="true" />}>{t('instructions.addGroup')}</Button>
    </Group>
    <p className={classes.draftHint}>{draftHint}</p>
    <output className={classes.srOnly}>{announcement}</output>
    <Modal opened={Boolean(removing)} onClose={() => setRemoving(undefined)}
      title={t(removing?.type === 'group' ? 'instructions.dissolve' : 'instructions.deleteBlock')}
      returnFocus={false} onExitTransitionEnd={restoreRemoveFocus}
      closeButtonProps={{ 'aria-label': t('common.close') }}>
      {removing && <>
        <p>{t(removing.type === 'group' ? 'instructions.dissolveHint' : 'instructions.deleteBlockHint', { name: nameOf(removing) })}</p>
        {removing.type === 'group' && !removing.enabled && removing.blocks.some(({ enabled, text }) => enabled && text.trim()) &&
          <p>{t('instructions.dissolveInactiveHint')}</p>}
        <Group justify="flex-end" gap="xs" mt="md">
          <Button type="button" variant="default" data-autofocus onClick={() => setRemoving(undefined)}>{t('common.cancel')}</Button>
          <Button type="button" color="red" disabled={disabled} onClick={() => remove(removing)}>
            {t(removing.type === 'group' ? 'instructions.dissolve' : 'instructions.deleteBlock')}
          </Button>
        </Group>
      </>}
    </Modal>
  </section>;
}

function SectionRow({ section, name, index, parent, disabled, dragged, expanded, controls, onToggle, actions, onEnable, onMove }: {
  section: InstructionSection;
  name: string;
  index: number;
  parent?: InstructionGroup;
  disabled: boolean;
  dragged?: InstructionSection;
  expanded: boolean;
  controls: string;
  onToggle: () => void;
  actions: ReactNode;
  onEnable: (enabled: boolean) => void;
  onMove: (direction: 'up' | 'down') => void;
}) {
  const { t, number } = useI18n();
  const base = section.type === 'base';
  const group = section.type === 'group';
  const canNest = group && (!dragged || dragged.type === 'block');
  const canDrop = !disabled && dragged?.id !== section.id && (!parent || !dragged || dragged.type === 'block');
  const { listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({ id: section.id, disabled, data: { section } });
  const icon = group ? <Folder size={16} /> : <FileText size={16} />;
  const gripLabel = t('instructions.dragSection', { name });
  const groupSize = group ? t('instructions.groupSize', { count: number.format(section.blocks.length) }) : undefined;

  return <div className={classes.row} ref={setNodeRef} data-dragging={isDragging || undefined}
    data-nesting={canNest || undefined} data-group-off={parent && !parent.enabled || undefined}>
    <Tooltip label={gripLabel} events={{ hover: true, focus: false, touch: false }}>
      <ActionIcon type="button" variant="subtle" disabled={disabled} ref={setActivatorNodeRef}
        className={`${classes.rowControl} ${classes.handle}`} aria-label={gripLabel} aria-keyshortcuts="ArrowUp ArrowDown" {...listeners}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          onMove(event.key === 'ArrowUp' ? 'up' : 'down');
        }}><GripVertical size={16} aria-hidden="true" /></ActionIcon>
    </Tooltip>
    <UnstyledButton type="button" className={classes.summary} disabled={disabled} id={`instruction-row-${section.id}`}
      aria-expanded={expanded} aria-controls={expanded || group ? controls : undefined}
      aria-describedby={parent && !parent.enabled ? `instruction-group-off-${section.id}` : undefined} onClick={onToggle}>
      <ChevronDown size={14} aria-hidden="true" className={classes.chevron} />
      <span className={classes.sectionIcon} aria-hidden="true">{icon}</span>
      <span className={classes.summaryText}>
        <span>{name}</span>
        {groupSize && <small className={classes.groupSize}>{groupSize}</small>}
      </span>
    </UnstyledButton>
    {parent && !parent.enabled && <span className={classes.srOnly} id={`instruction-group-off-${section.id}`}>{t('instructions.groupOff')}</span>}
    <div className={classes.rowActions}>{actions}</div>
    <div className={classes.rowStatus}>
      {base ? <span className={classes.alwaysOn}>{t('instructions.alwaysOn')}</span>
        : <Switch aria-label={t('instructions.enableSection', { name })} classNames={{ track: classes.switchTrack }}
          disabled={disabled} checked={section.enabled}
          onChange={(event) => onEnable(event.currentTarget.checked)} />}
    </div>
    <DropZone id={`before:${section.id}`} position="before" enabled={canDrop} destination={{ groupId: parent?.id, index }} />
    {group && <DropZone id={`inside:${section.id}`} position="inside" enabled={canDrop && canNest}
      destination={{ groupId: section.id, index: section.blocks.length }} />}
    <DropZone id={`after:${section.id}`} position="after" enabled={canDrop} destination={{ groupId: parent?.id, index: index + 1 }} />
  </div>;
}

function DropZone({ id, position, enabled, destination }: {
  id: string; position: 'before' | 'inside' | 'after'; enabled: boolean; destination: SectionDestination;
}) {
  const { setNodeRef, isOver } = useDroppable({ id, disabled: !enabled, data: { destination } });
  return <div ref={setNodeRef} className={classes.dropZone} data-position={position} data-over={enabled && isOver || undefined} aria-hidden="true" />;
}
