import { Alert, Button, Group, Loader, Modal, Select, Stack, Text, Textarea } from '@mantine/core';
import { variableFormat, variableValueLimit } from '@kuroko/contracts/variables';
import { useUnit } from 'effector-react';
import { ArrowLeft, Eye, Pencil, RotateCcw } from 'lucide-react';
import { useEffect, useId, useRef } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { PromptTextarea } from '../../shared/prompt-templates/TemplateHelp';
import { VariableAction, VariableRow, VariableRows, VariableValue } from '../../shared/variables/VariableRows';
import {
  $chatLocked, $chatSaveError, $chatVariableEdit, $chatVariables, chatSaveRetryRequested, chatVariableChangeRequested,
  chatVariableEditCancelled, chatVariableEditStarted, chatVariableEditSubmitted, chatVariableTextChanged, chatVariablesClosed,
  chatVariablesOpened,
} from './model';
import classes from './Chat.module.css';

export function ChatVariablesDialog() {
  const { t } = useI18n();
  const { panel, locked, edit, saveError, close, reload, retrySave, change, start, cancel, input, save } = useUnit({
    panel: $chatVariables, locked: $chatLocked, edit: $chatVariableEdit, close: chatVariablesClosed, reload: chatVariablesOpened,
    saveError: $chatSaveError, retrySave: chatSaveRetryRequested,
    change: chatVariableChangeRequested, start: chatVariableEditStarted, cancel: chatVariableEditCancelled,
    input: chatVariableTextChanged, save: chatVariableEditSubmitted,
  });
  const editorId = useId();
  const field = useRef<HTMLTextAreaElement>(null);
  const returnFocus = useRef<string>(null);
  const disabled = locked || Boolean(panel?.loading || panel?.error);
  const edited = edit?.variable;
  const readOnly = Boolean(edited?.fixed || edited?.conflict);
  const currentError = panel?.error ?? saveError;

  useEffect(() => {
    if (edited) {
      field.current?.focus();
    } else if (panel && !disabled && returnFocus.current) {
      document.getElementById(returnFocus.current)?.focus();
      returnFocus.current = null;
    }
  }, [edited, disabled, panel]);

  function closeDialog() {
    returnFocus.current = null;
    close();
  }

  return <Modal opened={panel !== null} onClose={closeDialog} title={t(edited ? readOnly ? 'variables.viewValue' : 'variables.editValue' : 'variables.title')}
    size={540} centered closeOnClickOutside={!edited} closeButtonProps={{ 'aria-label': t('common.close') }}>
    <Stack gap="md" aria-busy={panel?.loading}>
      {panel?.loading && !panel.data && <Group component="output" gap="xs"><Loader size="xs" /><Text size="sm">{t('common.loading')}</Text></Group>}
      {currentError && <Alert color="red" role="alert">
        <Stack gap="xs" align="flex-start">
          <span>{t(`error.${currentError}`)}</span>
          <Button type="button" variant="default" size="compact-sm" onClick={panel?.error ? () => { cancel(); reload(); } : retrySave}>
            {t(panel?.error || saveError === 'chat_conflict' ? 'common.retryLoad' : 'chat.retrySave')}
          </Button>
        </Stack>
      </Alert>}
      {edit && edited ? <form onSubmit={(event) => { event.preventDefault(); if (!readOnly && !disabled) save(); }}>
        <Stack gap="md">
          {readOnly ? <Textarea ref={field} label={edited.definition.name} value={edit.text} readOnly autosize minRows={3} maxRows={14}
            description={t(edited.conflict ? 'variables.incompatible' : 'variables.fixedInWorld')} dir="auto" /> : <PromptTextarea ref={field}
            scope="chat" label={edited.definition.name} value={edit.text} autosize minRows={4} maxRows={12} maxLength={variableValueLimit}
            dir={variableFormat(edited.definition) === 'json' ? 'ltr' : 'auto'} disabled={disabled} error={edit.invalid && t('variables.invalidValue')}
            onChange={(event) => input(event.currentTarget.value)} />}
          <Group className={classes['chat-variable-footer']} justify="space-between" gap="xs">
            <Button type="button" variant="default" onClick={cancel} leftSection={<ArrowLeft size={16} aria-hidden="true" />}>{t('variables.back')}</Button>
            {!readOnly && <Button type="submit" disabled={disabled}>{t('common.save')}</Button>}
          </Group>
        </Stack>
      </form> : panel?.data?.length ? <VariableRows>
        {panel.data.map((variable, index) => {
          const { definition: { name, options }, value, owner, source, fixed, conflict, overridden } = variable;
          const format = variableFormat(variable.definition);
          const selectable = Boolean(options && !fixed && !conflict);
          const actionId = `${editorId}-variable-${index}`;
          const displayValue = typeof value === 'string' && format !== 'json' ? value : JSON.stringify(value);
          const inspectOnly = Boolean(fixed || conflict);
          return <VariableRow key={`${owner}:${name}`} name={name} detail={t(fixed ? 'variables.fixedInWorld' : `variables.source.${source}`)}
            locked={fixed} message={conflict ? t('variables.incompatible') : undefined} actions={<>
              {!selectable && <VariableAction id={actionId} label={t(inspectOnly ? 'variables.viewValueNamed' : 'variables.editValueNamed', { name })}
                icon={inspectOnly ? Eye : Pencil} disabled={disabled} onClick={() => { returnFocus.current = actionId; start(variable); }} />}
              {overridden && <VariableAction label={t('variables.resetNamed', { name })} icon={RotateCcw} disabled={disabled}
                onClick={() => change({ name, owner })} />}
            </>}>
            {selectable ? <Select aria-label={t('variables.valueNamed', { name })} data={options} size="sm"
              value={typeof value === 'string' ? value : null} allowDeselect={false} disabled={disabled} searchable
              onChange={(next) => { if (next !== null) change({ name, owner, value: next }); }} />
              : <VariableValue value={displayValue} empty={t('variables.empty')} json={format === 'json'} />}
          </VariableRow>;
        })}
      </VariableRows> : panel?.data && <Text size="sm" c="dimmed">{t('variables.chatEmpty')}</Text>}
    </Stack>
  </Modal>;
}
