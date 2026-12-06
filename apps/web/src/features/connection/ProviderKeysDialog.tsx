import { useI18n } from '../../shared/i18n/i18n';
import { Button, Group, Modal, Stack, Text, TextInput } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useEffect, useRef, type SubmitEvent } from 'react';
import { connectionNameLimit, customUrlLimit, providers, readCustomApiOrigin, type Provider, type ProviderKey } from '@kuroko/contracts/connectionSettings';
import {
  $keyBeingConfirmed, $keyBeingDeleted, $keyPending, $keySubmission, connectionActionRequested,
  keyDeleteClosed, keyDeleteOpened, keyErrorCleared, keyOriginClosed, keyOriginOpened,
} from './model';
import form from '../../shared/styles/SettingsForm.module.css';
import classes from './ConnectionSettings.module.css';

export function ProviderKeysDialog({ provider, keys, baseUrl, selectedId, onClose }: {
  provider: Provider;
  keys: ProviderKey[];
  baseUrl: string;
  selectedId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [pending, feedback, perform, clearError, deleting, openDelete, dismissDelete, confirming, openConfirmation, dismissConfirmation] = useUnit([
    $keyPending, $keySubmission, connectionActionRequested, keyErrorCleared, $keyBeingDeleted, keyDeleteOpened, keyDeleteClosed,
    $keyBeingConfirmed, keyOriginOpened, keyOriginClosed,
  ]);
  const nameInput = useRef<HTMLInputElement>(null);
  const originInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const actionTrigger = useRef<HTMLButtonElement>(null);
  const draftOrigin = readCustomApiOrigin(baseUrl);

  useEffect(() => { if (deleting) cancel.current?.focus(); }, [deleting]);
  useEffect(() => {
    if (confirming) (confirming.id === selectedId && draftOrigin ? passwordInput : originInput).current?.focus();
  }, [confirming, selectedId, draftOrigin]);

  useEffect(() => {
    if (feedback.status === 'removed' || feedback.status === 'confirmed') {
      const frame = requestAnimationFrame(() => nameInput.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [feedback]);

  function add(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    perform({ kind: 'addKey', name: fields.get('name'), apiKey: fields.get('apiKey'), origin: fields.get('origin') });
  }

  function confirm(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!confirming) return;
    const fields = new FormData(event.currentTarget);
    perform({ kind: 'confirmKeyOrigin', id: confirming.id, origin: fields.get('origin'), currentPassword: fields.get('currentPassword') });
    if (passwordInput.current) passwordInput.current.value = '';
  }

  function cancelAction() {
    if (deleting) dismissDelete();
    else dismissConfirmation();
    clearError();
    requestAnimationFrame(() => actionTrigger.current?.focus());
  }

  return (
    <Modal opened onClose={onClose} title={t('connection.providerKeys', { provider: provider === 'custom' ? t('connection.custom') : providers[provider].label })} returnFocus={false} transitionProps={{ transition: 'fade' }}
      closeButtonProps={{ 'aria-label': t('common.close'), disabled: pending }} closeOnEscape={!pending} closeOnClickOutside={!pending}>
      <Stack gap="lg">
        {keys.length > 0 && (
          <ul className={classes['provider-key-list']} aria-label={t('connection.savedKeys')}>
            {keys.map((key) => (
              <li key={key.id} data-needs-origin={provider === 'custom' && !key.origin || undefined}>
                <div className={classes['provider-key-details']}>
                  <span>{key.name}</span>
                  {provider === 'custom' && <Text component="span" size="xs" c="dimmed">
                    {key.origin ? <bdi>{key.origin}</bdi> : t('connection.keyOriginUnconfirmed')}
                  </Text>}
                </div>
                <Group gap={4} className={classes['provider-key-actions']}>
                  {provider === 'custom' && !key.origin && <Button type="button" variant="subtle" size="compact-sm"
                    disabled={pending || Boolean(deleting || confirming)} aria-label={t('connection.confirmKeyNamed', { name: key.name })}
                    onClick={(event) => {
                      actionTrigger.current = event.currentTarget;
                      openConfirmation(key);
                    }}>{t('connection.confirmKeyOrigin')}</Button>}
                  <Button type="button" variant="subtle" color="red" size="compact-sm" disabled={pending || Boolean(deleting || confirming)}
                    aria-label={t('connection.deleteKeyNamed', { name: key.name })} onClick={(event) => {
                      actionTrigger.current = event.currentTarget;
                      openDelete(key);
                    }}>{t('common.delete')}</Button>
                </Group>
              </li>
            ))}
          </ul>
        )}
        {deleting ? (
          <Stack gap="sm">
            <p className={classes['connection-modal-copy']}>{t('connection.keyDeleteWarning', { name: deleting.name })}</p>
            <Group justify="flex-end">
              <Button ref={cancel} variant="default" disabled={pending} onClick={cancelAction}>{t('common.cancel')}</Button>
              <Button color="red" loading={pending} onClick={() => perform({ kind: 'deleteKey', id: deleting.id })}>{t('connection.deleteKey')}</Button>
            </Group>
          </Stack>
        ) : confirming ? (
          <form className={classes['provider-key-form']} method="post" onSubmit={confirm}>
            <p className={classes['connection-modal-copy']}>{t('connection.confirmKeyOriginHint', { name: confirming.name })}</p>
            <TextInput ref={originInput} type="url" label={t('connection.keyOrigin')} name="origin" required maxLength={customUrlLimit}
              defaultValue={confirming.id === selectedId ? draftOrigin : undefined} placeholder="https://example.com"
              readOnly={pending} onChange={clearError} spellCheck={false} />
            <TextInput ref={passwordInput} type="password" label={t('profile.currentPassword')} name="currentPassword"
              autoComplete="current-password" required maxLength={128} readOnly={pending} onChange={clearError} />
            <Group justify="flex-end">
              <Button type="button" variant="default" disabled={pending} onClick={cancelAction}>{t('common.cancel')}</Button>
              <Button type="submit" loading={pending}>{t('connection.confirmKeyOrigin')}</Button>
            </Group>
          </form>
        ) : (
          <form className={classes['provider-key-form']} method="post" onSubmit={add}>
            <TextInput ref={nameInput} data-autofocus label={t('connection.keyName')} name="name" required maxLength={connectionNameLimit}
              autoComplete="off" readOnly={pending} onChange={clearError} />
            {provider === 'custom' && <TextInput type="url" label={t('connection.keyOrigin')} name="origin" required maxLength={customUrlLimit}
              defaultValue={draftOrigin} placeholder="https://example.com" description={t('connection.keyOriginHint')}
              readOnly={pending} onChange={clearError} spellCheck={false} />}
            <TextInput type="password" label={t('common.apiKey')} name="apiKey" required description={t('connection.keyHint')}
              autoComplete="off" spellCheck={false} autoCapitalize="none" maxLength={4096} readOnly={pending} onChange={clearError} />
            <Group justify="flex-end"><Button type="submit" loading={pending}>{t('connection.addKey')}</Button></Group>
          </form>
        )}
        {feedback.status === 'error' && <p role="alert" className={form.error}>{t(`error.${feedback.code}`)}</p>}
        <output className={form.hint}>{feedback.status === 'removed' && t('connection.keyRemoved')}
          {feedback.status === 'confirmed' && t('connection.keyOriginConfirmed')}</output>
      </Stack>
    </Modal>
  );
}
