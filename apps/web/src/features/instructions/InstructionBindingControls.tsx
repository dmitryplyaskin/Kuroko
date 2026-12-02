import { Button, Group, Stack, Text } from '@mantine/core';
import { useUnit } from 'effector-react';
import { Check } from 'lucide-react';
import { useEffect, useMemo } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { $chatRealm, $chatSummary } from '../chat/model';
import { $instructionBindings, instructionBindingsClosed, instructionBindingsOpened, instructionBindingToggled } from './bindingsModel';

export function InstructionBindingControls({ id, disabled }: { id: string; disabled: boolean }) {
  const { t } = useI18n();
  const [chat, world, state, open, close, toggle] = useUnit([
    $chatSummary, $chatRealm, $instructionBindings, instructionBindingsOpened, instructionBindingsClosed, instructionBindingToggled,
  ]);
  const { id: chatId, realmId, title } = chat ?? {};
  const context = useMemo(() => ({ chatId, realmId }), [chatId, realmId]);
  useEffect(() => {
    const refresh = () => open(context);
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      close();
    };
  }, [context, id, open, close]);

  const current = state?.request.context === context ? state : null;
  const scopes = [
    { scope: 'default', visible: true },
    { scope: 'world', visible: Boolean(realmId) },
    { scope: 'chat', visible: Boolean(chatId) },
  ] as const;

  return <Stack gap="xs">
    <Text component="h2" size="sm" fw={600} m={0}>{t('instructions.bindings')}</Text>
    <Group gap="xs">
      {scopes.filter(({ visible }) => visible).map(({ scope }) => {
        const pinned = current?.bindings?.[scope] === id;
        const label = t(`instructions.binding.${scope}`);
        return <Button key={scope} type="button" size="sm" variant="default" aria-pressed={pinned}
          disabled={disabled || !current?.bindings || current.pending} loading={current?.saving === scope}
          leftSection={pinned ? <Check size={16} aria-hidden="true" /> : undefined}
          title={scope === 'chat' ? title || t('chat.untitled') : scope === 'world' ? world?.title : undefined}
          onClick={() => toggle({ scope, id })}>{label}</Button>;
      })}
    </Group>
    {(!current || (current.pending && !current.saving)) && <Text component="output" size="sm" c="dimmed">{t('common.loading')}</Text>}
    {current?.error && <Group gap="xs">
      <Text role="alert" size="sm" c="red">{t(`error.${current.error}`)}</Text>
      <Button type="button" variant="subtle" size="compact-sm" onClick={() => open(context)}>{t('common.retryLoad')}</Button>
    </Group>}
  </Stack>;
}
