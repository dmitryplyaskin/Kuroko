import { Alert, Button, Group } from '@mantine/core';
import { composeInstruction, instructionPresetTextLimit, readInstructionContent, readInstructionText } from '@kuroko/contracts/instructions';
import { useUnit } from 'effector-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { UiSlot } from '../../modules/UiSlot';
import { DiscardChangesDialog } from '../../shared/dialogs/DiscardChangesDialog';
import { PresetControls } from '../../shared/presets/PresetControls';
import { FileTransferButtons, ImportFeedback } from '../../shared/file-transfer/FileTransfer';
import library from '../../shared/library/Library.module.css';
import { $instructionDirty, $instructions, instructionDraftStarted, instructionPresetControls, instructionSectionEdited, instructionTransfer,
  instructionWorldChanged, instructionsOpened } from './model';
import { InstructionBindingControls } from './InstructionBindingControls';
import { insertPromptCode, PromptTemplateControls } from '../../shared/prompt-templates/PromptTemplateControls';
import { InstructionSections } from './InstructionSections';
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
          onImport={(file) => request({ kind: 'import', file, labels: {
            lorebook: t('realms.part.lorebook'), characters: t('realms.part.characters'),
            persona: t('instructions.personaContext'), scenario: t('realms.scenario'),
          } })} onExport={() => request({ kind: 'export' })} />
      </Group>
    </header>
    <ImportFeedback {...transfer} />
    <InstructionEditor />
  </section>;
}

function InstructionEditor() {
  const { t } = useI18n();
  const [view, dirty, open, editSection, editWorld, startDraft, transfer, request] = useUnit([
    $instructions, $instructionDirty, instructionsOpened, instructionSectionEdited, instructionWorldChanged,
    instructionDraftStarted, instructionTransfer.$state, instructionTransfer.requested,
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

  const { presets } = view.data;
  const saving = view.status === 'saving' || Boolean(transfer.pending);
  const { sections, worldId, worldTitle, baseId } = view.draft;
  const text = composeInstruction(sections);
  const baseText = sections.find((section) => section.type === 'base')!.text;
  const valid = Boolean(readInstructionContent(view.draft));

  return <div className={classes['instruction-editor']}>
    <PresetControls presets={presets} selectedId={baseId ?? null} disabled={saving} onExport={(id) => request({ kind: 'export', id })}
      saveDisabled={!valid} hasUnsavedChanges={dirty} model={instructionPresetControls} selectionFeedback="instructions.selected" />
    {baseId && <InstructionBindingControls id={baseId} disabled={saving} />}
    <UiSlot key={baseId} name="instructions.panel" context={{ presetId: baseId ?? null, realmId: worldId ?? null, dirty }} />
    <PromptTemplateControls text={text} disabled={saving} worldId={worldId} worldTitle={worldTitle}
      onUpdate={({ world, code }) => {
        const next = code ? insertPromptCode(input.current, baseText, code, instructionPresetTextLimit) : undefined;
        if (code && next === undefined) return false;
        editWorld({ baseText: next, ...(world !== undefined && { worldId: world?.id ?? null, worldTitle: world?.title }) });
        return true;
      }} />
    {text.trim() && !readInstructionText(text, instructionPresetTextLimit) && <Alert color="red" role="alert">{t('error.instruction_text_invalid')}</Alert>}
    <InstructionSections key={baseId} presetId={baseId ?? null} sections={sections} disabled={saving} baseInput={input} onEdit={editSection}
      draftHint={t(baseId ? 'instructions.editHint' : 'instructions.createHint')} />
    {baseId && <Button variant="default" disabled={saving} onClick={() => dirty ? setConfirmClear(true) : startDraft()}>
      {t('instructions.newDraft')}
    </Button>}
    <DiscardChangesDialog opened={confirmClear} onClose={() => setConfirmClear(false)} onDiscard={() => {
      setConfirmClear(false);
      startDraft();
    }} />
  </div>;
}
