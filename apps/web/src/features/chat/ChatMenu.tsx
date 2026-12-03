import { Menu, Modal, Radio, Stack } from '@mantine/core';
import { useUnit } from 'effector-react';
import { ArrowDownToLine, ArrowUpToLine, BookOpen, ChevronRight, List, MessageSquare, Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { useModuleExtensions } from '../../modules/ModuleExtensions';
import { TemplateGuideModal } from '../../shared/prompt-templates/TemplateHelp';
import { ChatPluginActions } from './ChatPluginActions';
import { defaultMessagePresentation, originalMessagePresentation } from './extensions';
import {
  $chatGmMode, $chatLocked, $unlinkedChat,
  chatCreateRequested, chatGmModeChanged, chatManagementDialogOpened, chatOpenRequested,
} from './model';
import chatClasses from './Chat.module.css';

export function ChatMenu({ chatId, title, hasMessages, scrollToStart, scrollToEnd, presentation }: {
  chatId: string; title?: string; hasMessages: boolean; scrollToStart: () => void; scrollToEnd: () => void;
  presentation?: { value: string; select: (value: string) => void };
}) {
  const { t, pluginText } = useI18n();
  const trigger = useRef<HTMLButtonElement>(null);
  const [guideOpened, setGuideOpened] = useState(false);
  const [presentationOpened, setPresentationOpened] = useState(false);
  const presentations = useModuleExtensions('chat.message.presentation');
  const {
    locked, gmMode, unlinkedChat, create, open, changeGmMode, show,
  } = useUnit({
    locked: $chatLocked, gmMode: $chatGmMode, unlinkedChat: $unlinkedChat,
    create: chatCreateRequested, open: chatOpenRequested, changeGmMode: chatGmModeChanged, show: chatManagementDialogOpened,
  });
  return (
    <>
      <ChatPluginActions locked={locked} trigger={trigger}
        context={chatId ? { chatId, title: title || t('chat.untitled'), surface: 'composer-menu' } : null}>
        {(items) => <Menu position="top-start" shadow="sm" width={248} withinPortal transitionProps={{ duration: 0 }}>
          <Menu.Target>
            <button ref={trigger} type="button" className={['icon-button', chatClasses['chat-menu-button']].join(' ')} aria-label={t('chat.menu')} title={t('chat.menu')}>
              <List size={20} aria-hidden="true" />
            </button>
          </Menu.Target>
          <Menu.Dropdown aria-label={t('chat.menu')}>
            {chatId && <Menu.Label className={chatClasses['chat-menu-title']}><bdi>{title || t('chat.untitled')}</bdi></Menu.Label>}
            <Menu.Item leftSection={<Plus size={16} aria-hidden="true" />} disabled={locked} onClick={create}>{t('chat.new')}</Menu.Item>
            <Menu.Item leftSection={<List size={16} aria-hidden="true" />} onClick={() => show({ kind: 'list' })}>{t('chat.savedChats')}</Menu.Item>
            {unlinkedChat && <Menu.Item leftSection={<ChevronRight size={16} aria-hidden="true" />} disabled={locked}
              onClick={() => open(unlinkedChat.id)}>{t('chat.openUnlinked')}</Menu.Item>}
            <Menu.Divider />
            <Menu.CheckboxItem checked={gmMode} onChange={changeGmMode} disabled={!chatId || locked}
              title={t('chat.gmModeDescription')}>{t('chat.gmMode')}</Menu.CheckboxItem>
            {chatId && presentation && presentations.length > 0 && <Menu.Item aria-haspopup="dialog"
              leftSection={<MessageSquare size={16} aria-hidden="true" />} onClick={() => setPresentationOpened(true)}>
              {t('chat.messagePresentation')}
            </Menu.Item>}
            {hasMessages && (
              <>
                <Menu.Divider />
                <Menu.Item leftSection={<ArrowUpToLine size={16} aria-hidden="true" />} onClick={scrollToStart}>{t('chat.historyStart')}</Menu.Item>
                <Menu.Item leftSection={<ArrowDownToLine size={16} aria-hidden="true" />} onClick={scrollToEnd}>{t('chat.historyEnd')}</Menu.Item>
              </>
            )}
            <Menu.Divider />
            <Menu.Item leftSection={<BookOpen size={16} aria-hidden="true" />} aria-haspopup="dialog" onClick={() => setGuideOpened(true)}>
              {t('templates.guideTitle')}
            </Menu.Item>
            {items}
          </Menu.Dropdown>
        </Menu>}
      </ChatPluginActions>

      {presentation && <Modal opened={presentationOpened} onClose={() => setPresentationOpened(false)} returnFocus={false}
        onExitTransitionEnd={() => trigger.current?.focus({ preventScroll: true })}
        title={t('chat.messagePresentation')} closeButtonProps={{ 'aria-label': t('common.close') }}>
        <Radio.Group className={chatClasses['chat-presentation-options']} aria-label={t('chat.messagePresentation')}
          value={presentation.value} onChange={presentation.select}>
          <Stack gap="sm">
            <Radio value={defaultMessagePresentation} label={t('chat.presentationDefault')} />
            <Radio value={originalMessagePresentation} label={t('chat.presentationOriginal')} />
            {presentations.map(({ id, label }) => <Radio key={id} value={id} label={<bdi>{label ? pluginText(label) : id}</bdi>} />)}
          </Stack>
        </Radio.Group>
      </Modal>}
      <TemplateGuideModal scope="chat" opened={guideOpened} onClose={() => setGuideOpened(false)}
        onExitTransitionEnd={() => trigger.current?.focus({ preventScroll: true })} />

    </>
  );
}
