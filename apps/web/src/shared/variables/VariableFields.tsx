import { Button, Group, Input, Modal, SegmentedControl, Select, Stack, Switch, Text, Textarea, TextInput } from '@mantine/core';
import { variableLimit, variableValueLimit } from '@kuroko/contracts/variables';
import { useUnit } from 'effector-react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useI18n } from '../i18n/i18n';
import { PromptTextarea } from '../prompt-templates/TemplateHelp';
import { variableOptions, type VariableDraft } from './variableDraft';
import { selectedVariableOption, type createVariableEditor } from './variableEditor';
import { VariableAction, VariableRow, VariableRows, VariableValue } from './VariableRows';
import classes from './VariableFields.module.css';

export function VariableFields({ variables, issue, disabled, scope, model }: {
  variables: VariableDraft[];
  issue?: string;
  disabled?: boolean;
  scope: 'worldValue' | 'personaValue';
  model: ReturnType<typeof createVariableEditor>;
}) {
  const { t } = useI18n();
  const { form, open, close, patch, choose, submit, confirmRemoval, remove } = useUnit({
    form: model.$form, open: model.open, close: model.close, patch: model.patch, choose: model.choose, submit: model.submit,
    confirmRemoval: model.confirmRemoval, remove: model.remove,
  });
  const invalidRow = issue?.startsWith('/variables/') ? variables[Number(issue.split('/')[2])] : undefined;
  const invalidId = invalidRow?.id;
  const editor = useRef<HTMLFormElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const deleteCancel = useRef<HTMLButtonElement>(null);
  const removalOpen = form?.removing === true;
  const formError = form?.error;

  useEffect(() => {
    if (invalidId) open({ id: invalidId, field: issue });
  }, [invalidId, issue, open]);

  useEffect(() => {
    if (formError) editor.current?.querySelector<HTMLElement>('[aria-invalid="true"]:not(:disabled)')?.focus();
  }, [formError]);

  useEffect(() => {
    if (removalOpen) deleteCancel.current?.focus();
  }, [removalOpen]);

  const draft = form?.draft;
  const selected = draft?.format === 'list' ? selectedVariableOption(draft) : undefined;
  const nameError = formError === 'name' || formError === 'duplicateName' ? t(`variables.error.${formError}`) : undefined;
  const title = form?.removing ? t('variables.removeTitle') : t(form?.isNew ? 'variables.new' : 'variables.editTitle');

  return <div className={classes.fields}>
    {variables.length > 0 ? <VariableRows>
      {variables.map((variable) => {
        const { id, name, source, format, options, fixed } = variable;
        return <VariableRow key={id} name={name} detail={t(fixed ? 'variables.fixedInWorld' : `variables.${format}`)} locked={fixed}
          actions={<VariableAction label={t('variables.editNamed', { name })} icon={Pencil} disabled={disabled} onClick={() => open({ id })} />}>
          {format === 'list' ? <Select aria-label={t('variables.valueNamed', { name })} value={source || null} data={variableOptions(options)}
            size="sm" searchable allowDeselect={false} disabled={disabled} onChange={(value) => { if (value !== null) choose({ id, value }); }} />
            : <VariableValue value={source} empty={t('variables.empty')} json={format === 'json'} />}
        </VariableRow>;
      })}
    </VariableRows> : <Text size="sm" c="dimmed">{t('variables.cardEmpty')}</Text>}
    <Button type="button" size="sm" variant="default" disabled={disabled || variables.length >= variableLimit}
      aria-haspopup="dialog" leftSection={<Plus size={16} aria-hidden="true" />} onClick={() => open({})}>{t('variables.add')}</Button>
    <Modal opened={form !== null} onClose={close} title={title} size="md" centered closeOnClickOutside={false}
      closeButtonProps={{ 'aria-label': t('common.close') }}>
      {form?.removing ? <Stack gap="md">
        <Text size="sm">{t('variables.removeBody', { name: form.draft.name })}</Text>
        <Group justify="flex-end" gap="xs">
          <Button ref={deleteCancel} type="button" variant="default" onClick={() => {
            confirmRemoval(false);
            requestAnimationFrame(() => deleteTrigger.current?.focus());
          }}>{t('common.cancel')}</Button>
          <Button type="button" color="red" onClick={remove}>{t('common.delete')}</Button>
        </Group>
      </Stack> : draft && <form ref={editor} noValidate onSubmit={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!disabled) submit();
      }}>
        <Stack gap="md">
          <TextInput label={t('variables.name')} description={t('variables.nameHelp')} value={draft.name} dir="ltr" maxLength={64}
            required data-autofocus={!formError || nameError ? true : undefined} error={nameError} disabled={disabled}
            onChange={(event) => patch({ name: event.currentTarget.value })} />
          <fieldset className={classes.type}>
            <Input.Label component="legend">{t('variables.format')}</Input.Label>
            <SegmentedControl<VariableDraft['format']> fullWidth size="sm" value={draft.format} disabled={disabled}
              data={(['text', 'list', 'json'] as const).map((value) => ({ value, label: t(`variables.${value}`) }))}
              onChange={(format) => patch({ format })} />
          </fieldset>
          {draft.format === 'list' ? <div className={classes.listFields}>
            <Textarea label={t('variables.options')} description={t('variables.optionsHelp')} value={draft.options} autosize minRows={3} maxRows={7}
              maxLength={variableValueLimit} data-autofocus={formError === 'options' || undefined}
              error={formError === 'options' && t('variables.invalidOptions')} disabled={disabled}
              onChange={(event) => patch({ options: event.currentTarget.value })} />
            <Select label={t('variables.selectedValue')} placeholder={t('variables.choosePlaceholder')} data={[...new Set(variableOptions(draft.options))]}
              value={selected ?? null} allowDeselect={false} searchable disabled={disabled || !selected}
              error={formError === 'value' && t('variables.chooseOption')} onChange={(source) => { if (source !== null) patch({ source }); }} />
          </div> : <PromptTextarea scope={scope} label={t('variables.value')} value={draft.source} maxLength={variableValueLimit} autosize minRows={3} maxRows={8}
            data-autofocus={formError === 'value' || undefined}
            dir={draft.format === 'json' ? 'ltr' : 'auto'} disabled={disabled} error={formError === 'value' && t('variables.invalidValue')}
            description={draft.format === 'json' ? t('variables.jsonHelp') : undefined}
            onChange={(event) => patch({ source: event.currentTarget.value })} />}
          {scope === 'worldValue' && <Switch label={t('variables.fixInWorld')} description={t('variables.fixInWorldHelp')} checked={draft.fixed}
            disabled={disabled} onChange={(event) => patch({ fixed: event.currentTarget.checked })} />}
          <div className={classes.footer}>
            {!form?.isNew && <Button ref={deleteTrigger} type="button" variant="subtle" color="red" disabled={disabled}
              leftSection={<Trash2 size={16} aria-hidden="true" />} onClick={() => confirmRemoval(true)}>{t('common.delete')}</Button>}
            <Group className={classes.commit} gap="xs">
              <Button type="button" variant="default" onClick={close}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={disabled}>{t(form?.isNew ? 'variables.addConfirm' : 'variables.apply')}</Button>
            </Group>
          </div>
        </Stack>
      </form>}
    </Modal>
  </div>;
}
