import { Button, Group, Stack, Text } from '@mantine/core';
import { useUnit } from 'effector-react';
import { Check, ChevronDown, Globe, MessageSquare } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef } from 'react';
import { DiscardChangesDialog } from '../../shared/dialogs/DiscardChangesDialog';
import { useI18n } from '../../shared/i18n/i18n';
import { LibraryAvatar } from '../../shared/library/LibraryItem';
import { RealmLink } from '../realms/RealmLink';
import { useRealmNavigation } from '../realms/useRealmNavigation';
import {
  $personaBindingContext, $personaBindings, personaBindingChanged, personaBindingsClosed, personaBindingsOpened,
} from './bindingsModel';
import classes from './Personas.module.css';

export function PersonaBindingControls({ id, disabled }: { id: string; disabled: boolean }) {
  const { t, date } = useI18n();
  const realms = useRealmNavigation();
  const { context, requestState, open, close, change } = useUnit({
    context: $personaBindingContext, requestState: $personaBindings,
    open: personaBindingsOpened, close: personaBindingsClosed, change: personaBindingChanged,
  });
  const state = requestState?.request.id === id && requestState.request.context === context ? requestState : null;
  const summary = useRef<HTMLElement>(null);
  const removing = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    open(id);
    return () => close();
  }, [id, open, close]);

  useLayoutEffect(() => {
    const button = removing.current;
    if (!button || state?.pending) return;
    if (document.activeElement === document.body) (button.isConnected ? button : summary.current)?.focus();
    removing.current = null;
  }, [state]);

  const scopes = [
    { scope: 'default', targetId: undefined },
    ...(context.realmId ? [{ scope: 'world', targetId: context.realmId }] as const : []),
    ...(context.chatId ? [{ scope: 'chat', targetId: context.chatId }] as const : []),
  ] as const;
  const bindings = state?.bindings;
  const groups = [
    { scope: 'world', title: 'personas.bindings.worlds', targets: bindings?.worlds },
    { scope: 'chat', title: 'personas.bindings.chats', targets: bindings?.chats },
  ] as const;
  return <details className={classes.editorSection} open>
    <summary ref={summary} className={classes.editorSummary}>
      <h2>{t('personas.bindings.label')} <ChevronDown size={18} aria-hidden="true" /></h2>
    </summary>
    <Stack gap="md" className={classes.sectionBody}>
      <Group gap="xs">
        {scopes.map(({ scope, targetId }) => {
          const pinned = bindings?.current[scope] === id;
          return <Button key={scope} type="button" size="sm" variant="default" className={classes.bindingButton} aria-pressed={pinned}
            leftSection={pinned ? <Check size={16} aria-hidden="true" /> : undefined}
            disabled={disabled || !bindings || state?.pending}
            loading={state?.saving?.scope === scope && state.saving.targetId === targetId && state.saving.pinned}
            onClick={() => change({ scope, targetId, pinned: !pinned })}>
            {t(`personas.bindings.${scope}`)}
          </Button>;
        })}
      </Group>
      {(!state || (state.pending && !state.saving)) && <Text component="output" c="dimmed" size="sm">{t('common.loading')}</Text>}
      {state?.error && <Group gap="xs">
        <Text role="alert" c="red" size="sm">{t(`error.${state.error}`)}</Text>
        {!bindings && <Button type="button" size="compact-sm" variant="subtle" onClick={() => open(id)}>{t('common.retryLoad')}</Button>}
      </Group>}
      {bindings && !bindings.worlds.length && !bindings.chats.length &&
        <Text c="dimmed" size="sm">{t('personas.bindings.empty')}</Text>}
      {groups.map(({ scope, title, targets }) => targets?.length ? <div key={scope}>
        <Text component="h3" size="sm" fw={600}>{t(title)}</Text>
        <ul className={classes.bindingList}>
          {targets.map((target) => {
            const name = target.title || t('chat.untitled');
            const chat = 'createdAt' in target ? target : null;
            const realm = 'createdAt' in target ? target.realm : target;
            const created = chat && date.format(chat.createdAt);
            const realmLink = realm && <RealmLink title={realm.title}
              disabled={disabled || realms.disabled(realm.id)} onClick={() => realms.open(realm.id)} />;
            return <li className={classes.bindingRow} key={target.id}>
              <div className={classes.bindingTarget}>
                <LibraryAvatar className={classes.bindingAvatar} lazy
                  src={realm?.hasAvatar ? `/api/realms/${encodeURIComponent(realm.id)}/avatar` : undefined}
                  placeholder={realm ? <Globe size={18} /> : <MessageSquare size={18} />} />
                <div className={classes.bindingCopy}>
                  {chat ? <>
                    <Text size="sm" dir="auto">{name}</Text>
                    <div className={classes.bindingMetadata}>
                      {realmLink}
                      <Text component="time" dateTime={new Date(chat.createdAt).toISOString()} size="xs" c="dimmed">{created}</Text>
                    </div>
                  </> : realmLink}
                </div>
              </div>
              <Button type="button" variant="subtle" size="compact-sm"
                aria-label={t('personas.bindings.removeNamed', { name: created ? `${name}, ${created}` : name })}
                disabled={disabled || state?.pending} loading={state?.saving?.scope === scope &&
                  state.saving.targetId === target.id && !state.saving.pinned}
                onClick={(event) => {
                  removing.current = event.currentTarget;
                  change({ scope, targetId: target.id, pinned: false });
                }}>
                {t('personas.bindings.remove')}
              </Button>
            </li>;
          })}
        </ul>
      </div> : null)}
    </Stack>
    <DiscardChangesDialog {...realms.confirmation} />
  </details>;
}
