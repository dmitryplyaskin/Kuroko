import type { ChatActionContext } from '@kuroko/plugin-sdk';
import { Menu, Modal } from '@mantine/core';
import { Suspense, useEffect, useState, type ReactNode, type RefObject } from 'react';
import { useModuleExtensions } from '../../modules/ModuleExtensions';
import { ViewErrorBoundary } from '../../modules/ViewErrorBoundary';
import { useI18n } from '../../shared/i18n/i18n';
import { notify } from '../../shared/notifications/notifications';
import type { ChatAction } from './chatActionsSlot';

export function ChatPluginActions({ context, locked, trigger, children }: {
  context: ChatActionContext | null;
  locked: boolean;
  trigger: RefObject<HTMLButtonElement | null>;
  children: (items: ReactNode) => ReactNode;
}) {
  const { t, pluginText } = useI18n();
  const actions = useModuleExtensions('chat.actions');
  const available = context ? actions.filter(({ surfaces }) =>
    surfaces?.includes(context.surface) ?? (context.surface !== 'composer-menu')) : [];
  const [dialog, setDialog] = useState<{ id: string; opened: boolean } | null>(null);
  const selected = available.find(({ id }) => id === dialog?.id);
  const View = selected?.View;

  useEffect(() => () => setDialog(null), []);

  function closeDialog() {
    setDialog((current) => current && { ...current, opened: false });
  }

  async function activate(action: ChatAction) {
    if (!context || locked) return;
    if (action.View) {
      setDialog({ id: action.id, opened: true });
      return;
    }
    try {
      await action.run(context);
    } catch (error) {
      console.error('chat_action_failed', { id: action.id, error });
      notify({ tone: 'error', message: 'error.chat_action_failed' });
    }
  }

  return <>
    {children(available.length ? <>
      <Menu.Divider />
      {available.map((action) => <Menu.Item key={action.id} disabled={locked}
        aria-haspopup={action.View ? 'dialog' : undefined} onClick={() => void activate(action)}>
        <bdi>{pluginText(action.label)}</bdi>
      </Menu.Item>)}
    </> : null)}
    {context && dialog && selected && View && <Modal opened={dialog.opened} title={<bdi>{pluginText(selected.label)}</bdi>} centered
      onClose={closeDialog} returnFocus={false} closeButtonProps={{ 'aria-label': t('common.close') }}
      onExitTransitionEnd={() => { setDialog(null); trigger.current?.focus({ preventScroll: true }); }}>
      <ViewErrorBoundary key={selected.id} fallback={<p role="alert">{t('error.chat_action_failed')}</p>}
        onError={(error) => console.error('chat_action_failed', { id: selected.id, error })}>
        <Suspense fallback={<output>{t('common.loading')}</output>}>
          <View context={context} close={closeDialog} />
        </Suspense>
      </ViewErrorBoundary>
    </Modal>}
  </>;
}
