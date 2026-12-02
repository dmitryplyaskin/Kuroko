import { Alert, Button, Group } from '@mantine/core';
import { instructionTextLimit, readInstructionText } from '@kuroko/contracts/instructions';
import { useUnit } from 'effector-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { PromptTextarea } from '../../shared/prompt-templates/TemplateHelp';
import { DiscardChangesDialog } from '../../shared/dialogs/DiscardChangesDialog';
import { PresetControls } from '../../shared/presets/PresetControls';
import { FileTransferButtons, ImportFeedback } from '../../shared/file-transfer/FileTransfer';
import library from '../../shared/library/Library.module.css';
import { $instructionDirty, $instructions, changeInstructionFx, instructionDraftChanged, instructionPresetControls, instructionTransfer, instructionsOpened } from './model';
import { insertPromptCode, PromptTemplateControls } from '../../shared/prompt-templates/PromptTemplateControls';
import classes from './Instructions.module.css';

export default function Instructions() {
  const { t } = useI18n();
  const [view, transfer, request] = useUnit([$instructions, instructionTransfer.$state, instructionTransfer.requested]);
  return <section aria-labelledby="instructions-title">
    <header className={`page-heading ${library['library-heading']}`}>
      <div>
        <h1 id="instructions-title" tabIndex={-1}>{t('instructions.label')}</h1>
        <p>{t('instructions.description')}</p>
      </div>
      <Group gap="xs">
        <FileTransferButtons pending={transfer.pending} disabled={view.status !== 'ready'} exportDisabled={view.status === 'ready' && !view.data.presets.length}
          onImport={(file) => request({ kind: 'import', file })} onExport={() => request({ kind: 'export' })} />
      </Group>
    </header>
    <ImportFeedback {...transfer} />
    <InstructionEditor />
  </section>;
}

function InstructionEditor() {
  const { t } = useI18n();
  const [view, dirty, open, edit, change, transfer, request] = useUnit([
    $instructions, $instructionDirty, instructionsOpened, instructionDraftChanged, changeInstructionFx, instructionTransfer.$state, instructionTransfer.requested,
  ]);
  const input = useRef<HTMLTextAreaElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  useEffect(() => { open(); }, [open]);

  if (view.status === 'error') {
    return <div className={classes['instruction-editor']}>
      <p role="alert" className={classes['instruction-error']}>{t(`error.${view.code}`)}</p>
      <Button variant="default" onClick={open}>{t('common.retryLoad')}</Button>
    </div>;
  }
  if (view.status !== 'ready' && view.status !== 'saving') return <output>{t('instructions.loading')}</output>;

  const { activePresetId, presets } = view.data;
  const saving = view.status === 'saving' || Boolean(transfer.pending);
  const { text, worldId, worldTitle } = view.draft;
  const valid = Boolean(readInstructionText(text));

  return <div className={classes['instruction-editor']}>
    <PresetControls presets={presets} selectedId={activePresetId} disabled={saving} onExport={(id) => request({ kind: 'export', id })}
      saveDisabled={!valid} hasUnsavedChanges={dirty} model={instructionPresetControls} />
    <PromptTemplateControls text={text} disabled={saving} worldId={worldId} worldTitle={worldTitle}
      onUpdate={({ world, code }) => {
        const next = code ? insertPromptCode(input.current, text, code, instructionTextLimit) : text;
        if (next === undefined) return false;
        edit({ text: next, ...(world !== undefined && { worldId: world?.id ?? null, worldTitle: world?.title }) });
        return true;
      }} />
    <PromptTextarea scope="chat" label={t('instructions.text')} ref={input} classNames={{ input: classes['instruction-editor-input'] }}
      description={t(activePresetId ? 'instructions.editHint' : 'instructions.createHint')}
      value={text} maxLength={instructionTextLimit} resize="vertical" readOnly={saving}
      error={text.trim() && !valid ? t('error.instruction_text_invalid') : undefined}
      onChange={({ currentTarget }) => edit({ text: currentTarget.value })} />
    {activePresetId ? <Button variant="default" disabled={saving}
      onClick={() => dirty ? setConfirmClear(true) : void change({ kind: 'clear' }).catch(() => {})}>{t('instructions.clear')}</Button>
      : <output className={classes['instruction-status']}>{t('instructions.inactive')}</output>}
    <DiscardChangesDialog opened={confirmClear} onClose={() => setConfirmClear(false)} onDiscard={() => {
      setConfirmClear(false);
      void change({ kind: 'clear' }).catch(() => {});
    }} />
    {view.error && <Alert color="red" role="alert">{t(`error.${view.error}`)}</Alert>}
  </div>;
}
