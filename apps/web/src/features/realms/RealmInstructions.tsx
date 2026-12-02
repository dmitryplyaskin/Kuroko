import { instructionTextLimit } from '@kuroko/contracts/instructions';
import { realmInstructionModes, type RealmInstructions as Instructions } from '@kuroko/contracts/realms';
import { Button, Group, NativeSelect } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useEffect, useRef } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { insertPromptCode, PromptTemplateControls } from '../../shared/prompt-templates/PromptTemplateControls';
import { PromptTextarea } from '../../shared/prompt-templates/TemplateHelp';
import { TextTokenCount } from '../../shared/token-counts/TextTokenCount';
import { $realmInstructionPresets, realmInstructionPresetsOpened } from './model';
import classes from './Realms.module.css';

export function RealmInstructions({ value, issue, onChange, worldId, busy }: {
  value?: Instructions; issue?: string; onChange: (instructions: Instructions) => void; worldId?: string; busy: boolean;
}) {
  const { t } = useI18n();
  const [catalog, load] = useUnit([$realmInstructionPresets, realmInstructionPresetsOpened]);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { load(); }, [load]);

  const mode = value?.mode ?? 'append';
  const text = value?.text ?? '';
  const preset = value?.preset;
  const selected = preset ? preset.id ?? 'imported' : '';
  const presets = catalog.status === 'ready' ? catalog.presets : [];
  const presetText = presets.find(({ id }) => id === selected)?.text ?? preset?.text;
  const options = [
    { value: '', label: t('realms.instructions.noPreset') },
    ...presets.map(({ id, name }) => ({ value: id, label: name })),
  ];
  if (preset && !presets.some(({ id }) => id === selected)) {
    options.push({ value: selected, label: preset.name });
  }

  return <div className={classes['realms-record-fields']}>
    <NativeSelect label={t('realms.instructions.preset')}
      description={presetText && <TextTokenCount text={presetText} />} inputWrapperOrder={['label', 'input', 'description', 'error']}
      value={selected} data={options} disabled={busy} error={issue === '/instructions/preset'}
      onChange={(event) => {
        const next = presets.find(({ id }) => id === event.currentTarget.value);
        onChange({ ...value, mode: next ? value?.mode ?? 'replace' : mode,
          preset: next ? { id: next.id, name: next.name, text: next.text, sections: next.sections } : undefined });
      }} />
    {catalog.status === 'loading' && <output className={classes['realms-muted']}>{t('common.loading')}</output>}
    {catalog.status === 'error' && <Group gap="xs">
      <p className={classes['realms-error']} role="alert">{t(`error.${catalog.code}`)}</p>
      <Button type="button" variant="subtle" onClick={load}>{t('common.retryLoad')}</Button>
    </Group>}
    <NativeSelect label={t('realms.instructions.mode')} value={mode}
      inputWrapperOrder={['label', 'input', 'description', 'error']}
      description={t(`realms.instructions.${mode}Hint`)}
      data={realmInstructionModes.map((option) => ({ value: option, label: t(`realms.instructions.${option}`) }))}
      onChange={(event) => onChange({ ...value, mode: event.currentTarget.value === 'replace' ? 'replace' : 'append' })} />
    <PromptTemplateControls text={text} worldId={worldId} fixedWorld disabled={busy} onUpdate={({ code }) => {
      if (!code) return true;
      const next = insertPromptCode(input.current, text, code, instructionTextLimit);
      if (next === undefined) return false;
      onChange({ ...value, mode, text: next });
      return true;
    }} />
    <PromptTextarea scope="worldInstruction" label={t('realms.instructions.text')} ref={input}
      value={text} autosize minRows={8} maxRows={24} maxLength={instructionTextLimit} error={issue === '/instructions/text'}
      onChange={(event) => onChange({ ...value, mode, text: event.currentTarget.value || undefined })} />
  </div>;
}
