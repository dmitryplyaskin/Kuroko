import { ActionIcon, Button, Menu, Modal, Select, TextInput, Tooltip } from '@mantine/core';
import { presetNameLimit, type RevisionedPreset } from '@kuroko/contracts/presets';
import { Copy, Download, Ellipsis, Pencil, Plus, Save, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useUnit } from 'effector-react';
import type { PresetControlsModel } from '../../platform/presets';
import { DiscardChangesDialog } from '../dialogs/DiscardChangesDialog';
import { useI18n, type MessageKey } from '../i18n/i18n';
import './presetControls.css';

type Props = {
  presets: readonly RevisionedPreset[];
  selectedId: string | null;
  disabled?: boolean;
  saveDisabled?: boolean;
  hasUnsavedChanges?: boolean;
  validateBeforeSave?: () => boolean;
  onExport?: (id: string) => void;
  selectionFeedback?: MessageKey;
  model: PresetControlsModel;
};

const dialogTitle = {
  create: 'presets.create', rename: 'presets.rename', copy: 'presets.copy', delete: 'presets.confirmDelete',
} as const;
const feedback = {
  apply: 'presets.applied', update: 'presets.saved', create: 'presets.created',
  rename: 'presets.renamed', copy: 'presets.copied', delete: 'presets.deleted',
} as const;

export function PresetControls({ presets, selectedId, disabled, saveDisabled, hasUnsavedChanges, validateBeforeSave, onExport, model, selectionFeedback }: Props) {
  const { t } = useI18n();
  const [{ dialog, name, submission }, openDialog, close, setName, run, submit] = useUnit([
    model.$state, model.opened, model.closed, model.nameChanged, model.requested, model.submitted,
  ]);
  const [pendingPreset, setPendingPreset] = useState<string | null>(null);
  const [search, setSearch] = useState<string | null>(null);
  const pending = submission.status === 'pending';
  const issue = submission.status === 'error' ? submission.code : undefined;
  const completed = submission.status === 'done' ? submission.action : undefined;
  const select = useRef<HTMLInputElement>(null);
  const create = useRef<HTMLButtonElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const dialogReturnFocus = useRef<'create' | 'more' | 'select'>('create');
  const selected = presets.find(({ id }) => id === selectedId);
  const nameError = dialog?.kind !== 'delete' && (issue === 'preset_name_invalid' || issue === 'preset_name_taken');
  const deleteConflict = dialog?.kind === 'delete' && issue === 'preset_conflict';

  useEffect(() => {
    if (dialog && nameError) nameInput.current?.focus();
  }, [dialog, nameError]);

  function open(next: Parameters<typeof openDialog>[0]) {
    if (disabled || pending) return;
    if (next.kind === 'create' && (saveDisabled || validateBeforeSave?.() === false)) return;
    dialogReturnFocus.current = next.kind === 'create' ? 'create' : 'more';
    openDialog(next);
  }

  function restoreDialogFocus() {
    const target = completed === 'delete' ? 'select' : dialogReturnFocus.current;
    const button = target === 'create' ? create.current : target === 'more' ? more.current : select.current;
    (button ?? create.current)?.focus();
  }

  const tooltipEvents = { hover: true, focus: true, touch: false };
  return <div className="preset-controls">
    {presets.length === 0 ? <div className="preset-controls-empty">
      <span>{t('presets.empty')}</span>
      <Button ref={create} type="button" leftSection={<Plus size={18} aria-hidden="true" />} aria-haspopup="dialog"
        disabled={saveDisabled || (disabled && !pending)} loading={pending} onClick={() => open({ kind: 'create' })}>
        {t('presets.create')}
      </Button>
    </div> : <div className="preset-controls-row">
      <Select ref={select} className="preset-controls-select" classNames={{ dropdown: 'preset-controls-dropdown', option: 'preset-controls-option' }}
        size="md" aria-label={t('presets.label')} aria-autocomplete="list" placeholder={t('presets.choose')} title={selected?.name}
        nothingFoundMessage={t('presets.noResults')} allowDeselect={false}
        searchable openOnFocus={false}
        value={selected?.id ?? null} data={presets.map(({ id, name }) => ({ value: id, label: name }))}
        searchValue={search ?? selected?.name ?? ''}
        onSearchChange={(query) => setSearch(query === (selected?.name ?? '') ? null : query)}
        onDropdownClose={() => setSearch(null)}
        disabled={disabled && !pending} readOnly={pending} comboboxProps={{ transitionProps: { duration: 0 } }}
        onOptionSubmit={(id) => {
          if (disabled || pending || id === selectedId) return;
          if (hasUnsavedChanges) setPendingPreset(id);
          else run({ kind: 'apply', id });
        }} />
      <Tooltip label={t('presets.save')} events={tooltipEvents}>
        <ActionIcon type="button" size={44} variant={hasUnsavedChanges ? 'filled' : 'default'} aria-label={t('presets.save')}
          disabled={!selected || saveDisabled || (disabled && !pending)} data-disabled={pending || undefined}
          aria-disabled={pending || undefined}
          onClick={() => {
            if (selected && !disabled && !pending && !saveDisabled && validateBeforeSave?.() !== false) {
              run({ kind: 'update', id: selected.id });
            }
          }}>
          <Save size={18} aria-hidden="true" />
        </ActionIcon>
      </Tooltip>
      <Tooltip label={t('presets.create')} events={tooltipEvents}>
        <ActionIcon ref={create} type="button" size={44} variant="default" aria-label={t('presets.create')} aria-haspopup="dialog"
          disabled={saveDisabled || (disabled && !pending)} data-disabled={pending || undefined}
          aria-disabled={pending || undefined} onClick={() => open({ kind: 'create' })}>
          <Plus size={18} aria-hidden="true" />
        </ActionIcon>
      </Tooltip>
      <Menu position="bottom-end" transitionProps={{ duration: 0 }}>
        <Tooltip label={t('presets.more')} events={tooltipEvents}>
          <Menu.Target>
            <ActionIcon ref={more} type="button" size={44} variant="default" aria-label={t('presets.more')}
              disabled={!selected || disabled || pending}>
              <Ellipsis size={18} aria-hidden="true" />
            </ActionIcon>
          </Menu.Target>
        </Tooltip>
        {selected && <Menu.Dropdown>
          <Menu.Item leftSection={<Pencil size={16} aria-hidden="true" />} aria-haspopup="dialog"
            onClick={() => open({ kind: 'rename', preset: selected })}>{t('presets.rename')}</Menu.Item>
          <Menu.Item leftSection={<Copy size={16} aria-hidden="true" />} aria-haspopup="dialog"
            onClick={() => open({ kind: 'copy', preset: selected })}>{t('presets.copy')}</Menu.Item>
          {onExport && <Menu.Item leftSection={<Download size={16} aria-hidden="true" />}
            onClick={() => onExport(selected.id)}>{t('transfer.exportPreset')}</Menu.Item>}
          <Menu.Item color="var(--kr-danger)" leftSection={<Trash2 size={16} aria-hidden="true" />} aria-haspopup="dialog"
            onClick={() => open({ kind: 'delete', preset: selected })}>{t('presets.delete')}</Menu.Item>
        </Menu.Dropdown>}
      </Menu>
    </div>}
    {!dialog && issue && <p className="preset-controls-error" role="alert">{t(`error.${issue}`)}</p>}
    <output className="preset-controls-feedback">
      {!dialog && !issue && (pending ? t('common.loading') : hasUnsavedChanges ? t('presets.unsaved') :
        completed && t(completed === 'apply' ? selectionFeedback ?? feedback.apply : feedback[completed]))}
    </output>

    <DiscardChangesDialog opened={pendingPreset !== null} onClose={() => setPendingPreset(null)} onDiscard={() => {
      if (pendingPreset !== null) run({ kind: 'apply', id: pendingPreset });
      setPendingPreset(null);
    }} />
    <Modal opened={dialog !== null} onClose={close} title={dialog && t(dialogTitle[dialog.kind])}
      returnFocus={false} onExitTransitionEnd={restoreDialogFocus} closeOnEscape={!pending} closeOnClickOutside={!pending}
      closeButtonProps={{ 'aria-label': t('common.close'), disabled: pending }} transitionProps={{ transition: 'fade' }}>
      {dialog && <form className="preset-controls-dialog" onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && !pending && !deleteConflict && (dialog.kind !== 'create' || !saveDisabled)) submit();
      }} noValidate>
        {dialog.kind === 'delete' ? <p>{t('presets.deleteBody', { name: dialog.preset.name })}</p>
          : <TextInput ref={nameInput} data-autofocus label={t('presets.name')} value={name} required readOnly={pending}
            maxLength={presetNameLimit} error={nameError && issue ? <span role="alert">{t(`error.${issue}`)}</span> : undefined}
            onChange={(event) => setName(event.currentTarget.value)} />}
        {issue && !nameError && <p className="preset-controls-error" role="alert">{t(deleteConflict ? 'presets.deleteConflict' : `error.${issue}`)}</p>}
        <div className="preset-controls-dialog-actions">
          <Button type="button" variant="default" data-autofocus={dialog.kind === 'delete' || undefined}
            disabled={pending} onClick={close}>{t('common.cancel')}</Button>
          <Button type="submit" color={dialog.kind === 'delete' ? 'red' : undefined} loading={pending}
            disabled={disabled || deleteConflict || (dialog.kind === 'create' && saveDisabled)}>
            {t(dialog.kind === 'delete' ? 'presets.delete' : dialog.kind === 'rename' ? 'common.save' : dialogTitle[dialog.kind])}
          </Button>
        </div>
      </form>}
    </Modal>
  </div>;
}
