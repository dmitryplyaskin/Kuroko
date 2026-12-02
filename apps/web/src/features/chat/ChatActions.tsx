import type { ChatSummary } from '@kuroko/contracts/chat';
import type { ChatActionContext } from '@kuroko/plugin-sdk';
import { ActionIcon, Menu, Modal } from '@mantine/core';
import { useUnit } from 'effector-react';
import { BookOpen, Copy, Download, Ellipsis, Globe, List, Pencil, SlidersHorizontal, Trash2 } from 'lucide-react';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useModuleExtensions } from '../../modules/ModuleExtensions';
import { ViewErrorBoundary } from '../../modules/ViewErrorBoundary';
import { useI18n } from '../../shared/i18n/i18n';
import { notify } from '../../shared/notifications/notifications';
import { chatCopyRequested, chatExportRequested, chatManagementDialogOpened, chatVariablesOpened, type ChatManagementSurface } from './model';
import type { ChatAction } from './chatActionsSlot';
import { ChatStatus } from './ChatStatus';
import { ChatWorkerStatus } from './ChatWorkerStatus';
import { chatMemoryOpened } from './chatMemoryModel';
import classes from './Chat.module.css';

export function ChatActions({ chat, locked, surface, fromList, realm, onOpenLog }: {
  chat: ChatSummary; locked: boolean; surface: ChatManagementSurface; fromList?: boolean; onOpenLog: () => void;
  realm?: { id: string; title: string; disabled: boolean; onOpen: () => void };
}) {
  const { t, pluginText } = useI18n();
  const { show, copy, download, variables, memory } = useUnit({ show: chatManagementDialogOpened, copy: chatCopyRequested,
    download: chatExportRequested, variables: chatVariablesOpened, memory: chatMemoryOpened });
  const name = chat.title || t('chat.untitled');
  const inChatHeader = surface === 'chat' && !fromList;
  const remove = () => show({ kind: 'delete', chat, surface, fromList });
  const actions = useModuleExtensions('chat.actions');
  const availableActions = fromList ? [] : actions.filter(({ surfaces }) => !surfaces || surfaces.includes(surface));
  const [dialog, setDialog] = useState<{ id: string; opened: boolean } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const selected = availableActions.find(({ id }) => id === dialog?.id);
  const View = selected?.View;
  const context: ChatActionContext = { chatId: chat.id, title: name, surface };

  useEffect(() => () => setDialog(null), []);

  function closeDialog() {
    setDialog((current) => current && { ...current, opened: false });
  }

  async function activate(action: ChatAction) {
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

  return <div className={classes['chat-actions']}>
    {inChatHeader && <>
      <ChatStatus key={chat.id} chatId={chat.id} realmId={realm?.id} locked={locked} />
      <ChatWorkerStatus key={`workers-${chat.id}`} chatId={chat.id} />
    </>}
    {!inChatHeader && <ActionIcon type="button" size={40} variant="subtle" color="red" disabled={locked} aria-haspopup="dialog"
      aria-label={t('chat.deleteNamed', { name })} title={t('common.delete')} onClick={remove}>
      <Trash2 size={16} aria-hidden="true" />
    </ActionIcon>}
    <Menu position="bottom-end" shadow="sm" width={224}>
      <Menu.Target>
        <ActionIcon ref={trigger} type="button" size={40} variant="subtle" disabled={locked && !inChatHeader}
          aria-label={t('chat.actionsNamed', { name })} title={t('chat.actionsMenu')}>
          <Ellipsis size={18} aria-hidden="true" />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown aria-label={t('chat.actionsNamed', { name })}>
        {inChatHeader && <>
          <Menu.Label className={classes['chat-menu-title']}><bdi>{name}</bdi></Menu.Label>
          {realm && <Menu.Item className={classes['chat-menu-world']} leftSection={<Globe size={16} aria-hidden="true" />}
            disabled={realm.disabled} onClick={realm.onOpen}>
            <bdi>{t('realms.reference', { title: realm.title })}</bdi>
          </Menu.Item>}
          <Menu.Divider />
        </>}
        {inChatHeader && <Menu.Item leftSection={<SlidersHorizontal size={16} aria-hidden="true" />} aria-haspopup="dialog"
          disabled={locked} onClick={variables}>{t('variables.title')}</Menu.Item>}
        {inChatHeader && <Menu.Item leftSection={<BookOpen size={16} aria-hidden="true" />} aria-haspopup="dialog"
          onClick={() => memory(chat.id)}>{t('chatMemory.title')}</Menu.Item>}
        <Menu.Item leftSection={<Pencil size={16} aria-hidden="true" />} aria-haspopup="dialog" disabled={locked}
          onClick={() => show({ kind: 'rename', chat, surface, fromList })}>{t('chat.rename')}</Menu.Item>
        <Menu.Item leftSection={<Copy size={16} aria-hidden="true" />} disabled={locked} onClick={() => copy(chat)}>{t('chat.copyChat')}</Menu.Item>
        <Menu.Item leftSection={<List size={16} aria-hidden="true" />} onClick={onOpenLog}>{t('chat.openLog')}</Menu.Item>
        <Menu.Item leftSection={<Download size={16} aria-hidden="true" />} disabled={locked} onClick={() => download(chat.id)}>{t('chat.downloadJson')}</Menu.Item>
        {availableActions.length > 0 && <>
          <Menu.Divider />
          {availableActions.map((action) => <Menu.Item key={action.id} disabled={locked}
            aria-haspopup={action.View ? 'dialog' : undefined} onClick={() => void activate(action)}>
            <bdi>{pluginText(action.label)}</bdi>
          </Menu.Item>)}
        </>}
        {inChatHeader && <>
          <Menu.Divider />
          <Menu.Item leftSection={<Trash2 size={16} aria-hidden="true" />} color="red" aria-haspopup="dialog" disabled={locked}
            onClick={remove}>{t('common.delete')}</Menu.Item>
        </>}
      </Menu.Dropdown>
    </Menu>
    {dialog && selected && View && <Modal opened={dialog.opened} title={<bdi>{pluginText(selected.label)}</bdi>} centered
      onClose={closeDialog} returnFocus={false} closeButtonProps={{ 'aria-label': t('common.close') }}
      onExitTransitionEnd={() => { setDialog(null); trigger.current?.focus({ preventScroll: true }); }}>
      <ViewErrorBoundary key={selected.id} fallback={<p role="alert">{t('error.chat_action_failed')}</p>}
        onError={(error) => console.error('chat_action_failed', { id: selected.id, error })}>
        <Suspense fallback={<output>{t('common.loading')}</output>}>
          <View context={context} close={closeDialog} />
        </Suspense>
      </ViewErrorBoundary>
    </Modal>}
  </div>;
}
