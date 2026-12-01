import { instructionTextLimit } from '@kuroko/contracts/instructions';
import { realmInstructionModes, type RealmInstructions as Instructions } from '@kuroko/contracts/realms';
import { Button, Group, NativeSelect } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useEffect } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { PromptTextarea } from '../../shared/prompt-templates/TemplateHelp';
import { TextTokenCount } from '../../shared/token-counts/TextTokenCount';
import { $realmInstructionPresets, realmInstructionPresetsOpened } from './model';
import classes from './Realms.module.css';

export function RealmInstructions({ value, issue, onChange }: {
  value?: Instructions; issue?: string; onChange: (instructions: Instructions) => void;
}) {
  const { t } = useI18n();
  const [catalog, load] = useUnit([$realmInstructionPresets, realmInstructionPresetsOpened]);
  useEffect(() => { load(); }, [load]);

  const mode = value?.mode ?? 'append';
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
      value={selected} data={options} error={issue === '/instructions/preset'}
      onChange={(event) => {
        const next = presets.find(({ id }) => id === event.currentTarget.value);
        onChange({ ...value, mode, preset: next ? { id: next.id, name: next.name, text: next.text } : undefined });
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
    <PromptTextarea scope="worldInstruction" label={t('realms.instructions.text')}
      value={value?.text ?? ''} autosize minRows={8} maxRows={24} maxLength={instructionTextLimit} error={issue === '/instructions/text'}
      onChange={(event) => onChange({ ...value, mode, text: event.currentTarget.value || undefined })} />
  </div>;
}
