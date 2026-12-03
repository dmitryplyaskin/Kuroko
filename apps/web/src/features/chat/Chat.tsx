import { useI18n } from '../../shared/i18n/i18n';
import { Button, Group, Modal, Tabs, useComputedColorScheme } from '@mantine/core';
import { createWatch } from 'effector';
import { useProvidedScope, useUnit } from 'effector-react';
import { Bot, List, MessageSquare } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useModuleExtensions } from '../../modules/ModuleExtensions';
import { UiSlot, UiSlotView } from '../../modules/UiSlot';
import { chatActivityView } from './ChatActivity';
import { AgentConversation, AgentToolbar, ChatAgents } from './ChatAgents';
import { ChatComposer } from './ChatComposer';
import { ChatLog, ChatLogView } from './ChatLog';
import { agentLogTurns } from './chatLogActivity';
import { ChatMenu } from './ChatMenu';
import { ChatActions } from './ChatActions';
import { ChatManagementDialog } from './ChatManagementDialog';
import { ChatVariablesDialog } from './ChatVariablesDialog';
import { ChatMemoryDialog } from './ChatMemoryDialog';
import { ChatHistory, type ChatHistoryHandle } from './ChatHistory';
import { ChatMessage, ChatPicture } from './ChatMessage';
import { ChatPortraits, useChatPortraits } from './ChatPortraits';
import { $activeSession } from '../../platform/session/model';
import { DiscardChangesDialog } from '../../shared/dialogs/DiscardChangesDialog';
import { personaSelectionOpened } from '../personas/selectionModel';
import { useRealmNavigation } from '../realms/useRealmNavigation';
import { chatDisplayStyle } from './chatDisplayStyle';
import { defaultMessagePresentation, useChatInputTransforms } from './extensions';
import type { ChatImage, Message } from './message';
import {
  $activeSubagents, $chatAnnouncement, $chatRows, $chatVisible, $expandedReasoning, $messageEditor, $replyId, $replyPhase,
  $chatActivity, $chatEntry, $chatGmMode, $chatId, $chatLoadError, $chatLoading, $chatLocked, $chatMissing, $chatMessages, $chatRealm, $chatRegenerateId, $chatReplyVariants, $chatSaveError, $chatSummary,
  chatLoadRetryRequested, chatLogOpenRequested, chatSaveRetryRequested, type ChatEntry,
  chatHidden, chatShown, keepHistoryAtEndRequested, messageDeleteRequested, messageEditCancelled,
  chatTokenViewChanged, messageEditChanged, messageEditRequested, messageEditSubmitted, preparedMessageEditSubmitted, messageRegenerateRequested,
  messageSent, preparedMessageSent, reasoningToggled, replyVariantRequested,
} from './model';
import { $appliedChatSettings } from './settings/model';
import chatClasses from './Chat.module.css';
import logClasses from './ChatLog.module.css';

type Preview = { kind: 'preview'; image: ChatImage };
type Delete = { kind: 'delete'; message: Message };

export default function Chat() {
  const { t, pluginText } = useI18n();
  const scheme = useComputedColorScheme('light');
  const [dialog, setDialog] = useState<Preview | Delete>();
  const [selectedTab, setSelectedTab] = useState<{ entry: ChatEntry | null; value: string | null }>();
  const [presentations, setPresentations] = useState<Record<string, string>>({});
  const [agentView, setAgentView] = useState<{ entry: ChatEntry | null; key: string }>();
  const scope = useProvidedScope();
  const { automatic, manual } = useChatInputTransforms();
  const realms = useRealmNavigation();
  const {
    session, settings, rows, replyId, replyPhase, activeSubagents, announcement, editor, expandedReasoning, show, hide, openEditor,
    changeDraft, closeEditor, saveEdit, prepareEdit, remove, regenerateId, requestRegeneration, variants, selectVariant, toggleReasoning,
    activity, messages, chatId, chat, entry, openLog, realm, readPersona, gmMode, loading, locked, loadError, saveError, missing, visible, retryLoad, retrySave,
  } = useUnit({
    session: $activeSession, settings: $appliedChatSettings,
    rows: $chatRows, replyId: $replyId, replyPhase: $replyPhase, activeSubagents: $activeSubagents, announcement: $chatAnnouncement,
    editor: $messageEditor, expandedReasoning: $expandedReasoning, show: chatShown, hide: chatHidden,
    openEditor: messageEditRequested, changeDraft: messageEditChanged, closeEditor: messageEditCancelled,
    saveEdit: messageEditSubmitted, prepareEdit: preparedMessageEditSubmitted, remove: messageDeleteRequested, toggleReasoning: reasoningToggled,
    regenerateId: $chatRegenerateId, requestRegeneration: messageRegenerateRequested,
    variants: $chatReplyVariants, selectVariant: replyVariantRequested,
    activity: $chatActivity, messages: $chatMessages, chatId: $chatId, chat: $chatSummary, entry: $chatEntry, openLog: chatLogOpenRequested,
    realm: $chatRealm, gmMode: $chatGmMode,
    readPersona: personaSelectionOpened,
    loading: $chatLoading, locked: $chatLocked, loadError: $chatLoadError, saveError: $chatSaveError, missing: $chatMissing, visible: $chatVisible,
    retryLoad: chatLoadRetryRequested, retrySave: chatSaveRetryRequested,
  });
  const username = session?.user.username ?? '';
  const presentationId = presentations[chatId] ?? defaultMessagePresentation;
  const title = useRef<HTMLHeadingElement>(null);
  const chatTab = useRef<HTMLButtonElement>(null);
  const logTab = useRef<HTMLButtonElement>(null);
  const agentHeading = useRef<HTMLHeadingElement>(null);
  const history = useRef<ChatHistoryHandle>(null);
  const focusHistory = useCallback(() => history.current?.focus(), []);
  const { side, portraits, toggle: togglePortrait, close: closePortrait } = useChatPortraits(chatId, focusHistory);
  const jumpOnSend = useRef(false);
  const focusAfterDelete = useRef(false);
  const { entries, agents } = useMemo(() => chatActivityView(activity, messages), [activity, messages]);
  const pluginTabs = useModuleExtensions('chat.tabs');
  const currentAgentView = agentView?.entry === entry ? agentView : undefined;
  const agent = currentAgentView && agents.find(({ key }) => key === currentAgentView.key);
  const pluginContext = chat && !loading && !agent && !missing
    ? { chatId, title: chat.title || t('chat.untitled'), realmId: chat.realmId ?? null, locked } : null;
  const tab = selectedTab?.entry === entry ? selectedTab.value : entry?.tab ?? 'chat';
  const activeTab = tab === 'log' || (tab === 'agents' && agents.length > 0) ||
    (pluginContext && pluginTabs.some(({ id }) => id === tab)) ? tab : 'chat';
  const conversationVisible = visible && activeTab === 'chat' && !agent;
  const logVisible = visible && activeTab === 'log';
  const setTokenView = useUnit(chatTokenViewChanged);
  const tokenView = !visible ? 'hidden' : logVisible || agent ? 'log' : activeTab === 'chat' ? 'chat' : 'hidden';
  useEffect(() => {
    setTokenView(tokenView);
    return () => { setTokenView('hidden'); };
  }, [setTokenView, tokenView]);
  const agentKey = agent?.key;
  const agentTasks = agent?.tasks;
  const agentTurns = useMemo(() => agentTasks ? agentLogTurns(agentTasks) : [], [agentTasks]);
  const selectAgent = useCallback((key: string) => {
    setAgentView({ entry, key });
    setSelectedTab({ entry, value: 'chat' });
  }, [entry]);

  function backFromAgent() {
    if (agent?.parentKey) {
      setAgentView({ entry, key: agent.parentKey });
    } else {
      setAgentView(undefined);
      (activeTab === 'log' ? logTab : chatTab).current?.focus({ preventScroll: true });
    }
  }

  useLayoutEffect(() => {
    if (agentKey) agentHeading.current?.focus({ preventScroll: true });
  }, [agentKey]);

  useEffect(() => {
    if (tab !== activeTab && document.activeElement === document.body) chatTab.current?.focus({ preventScroll: true });
  }, [tab, activeTab]);

  const openDelete = useCallback((message: Message) => setDialog({ kind: 'delete', message }), []);
  const openPreview = useCallback((image: ChatImage) => setDialog({ kind: 'preview', image }), []);
  const setReasoningOpen = useCallback((id: number, afterToolCallId: string | undefined, open: boolean) =>
    toggleReasoning({ id, afterToolCallId, open }), [toggleReasoning]);
  const updateMessageDraft = useCallback((id: number, index: number, text: string) => changeDraft({ id, index, text }), [changeDraft]);
  const regenerate = useCallback((id: number) => {
    history.current?.focus();
    requestRegeneration(id);
  }, [requestRegeneration]);
  const renderMessage = useCallback((message: Message) => (
    <ChatMessage chatId={chatId} message={message} username={username} realm={realm ?? undefined}
      presentationActive={conversationVisible} presentationId={presentationId}
      userAvatar={message.author?.avatarId ? `/api/chats/${encodeURIComponent(chatId)}/author-avatars/${message.author.avatarId}` : undefined}
      onAvatarToggle={togglePortrait} activePortrait={portraits[message.role]}
      phase={message.id === replyId && replyPhase ? replyPhase : undefined} locked={locked}
      activeSubagents={message.id === replyId ? activeSubagents : undefined}
      editor={editor?.id === message.id ? editor : undefined}
      expandedReasoning={expandedReasoning.get(message.id)} onToggleReasoning={setReasoningOpen}
      onEdit={openEditor} onDraftChange={updateMessageDraft} onCancelEdit={closeEditor} onSaveEdit={(id) => {
        const transform = message.role !== 'user' ? undefined : message.inputTransformId
          ? manual.find(({ id: transformId }) => transformId === message.inputTransformId)
          : automatic ?? (message.modelText && manual.length === 1 ? manual[0] : undefined);
        if (transform) prepareEdit({ id, transform });
        else saveEdit(id);
      }} onSaveOriginalEdit={saveEdit}
      onRegenerate={message.id === regenerateId ? regenerate : undefined} variants={variants[message.id]} onSelectVariant={selectVariant}
      onDelete={openDelete} onPreview={openPreview} />
  ), [username, chatId, realm, togglePortrait, portraits, replyId, replyPhase, activeSubagents, locked, editor, expandedReasoning, setReasoningOpen, openEditor, updateMessageDraft,
    closeEditor, saveEdit, prepareEdit, automatic, manual, regenerateId, regenerate, variants, selectVariant, openDelete, openPreview,
    conversationVisible, presentationId]);

  useEffect(() => {
    if (!scope) return;
    const unwatchScroll = createWatch({ unit: keepHistoryAtEndRequested, scope, fn: () => history.current?.keepEndInView() });
    const unwatchSend = createWatch({ unit: messageSent, scope, fn: () => { jumpOnSend.current = true; } });
    const unwatchPreparedSend = createWatch({ unit: preparedMessageSent, scope, fn: () => { jumpOnSend.current = true; } });
    show();
    return () => {
      unwatchScroll();
      unwatchSend();
      unwatchPreparedSend();
      hide();
    };
  }, [scope, show, hide]);

  useEffect(() => {
    if (!session) return;
    readPersona();
    window.addEventListener('focus', readPersona);
    return () => window.removeEventListener('focus', readPersona);
  }, [session, readPersona]);

  useLayoutEffect(() => {
    if (!jumpOnSend.current) return;
    jumpOnSend.current = false;
    history.current?.scrollToEnd();
  }, [replyId]);

  function removeMessage(message: Message) {
    focusAfterDelete.current = true;
    remove(message.id);
    setDialog(undefined);
  }

  return (
    <Tabs className={chatClasses['chat-panel']} data-user-side={settings.userSide} value={activeTab}
      onChange={(value) => setSelectedTab({ entry, value })}
      keepMountedMode="display-none" variant="unstyled" style={chatDisplayStyle(settings, scheme)}>
      <h1 className={chatClasses['chat-sr-only']} dir="auto" id="chat-title" ref={title} tabIndex={-1}>{chat?.title || t('chat.title')}</h1>
      <header className={chatClasses['chat-workspace-header']}>
        {agent && <AgentToolbar agent={agent} heading={agentHeading} onBack={backFromAgent} />}
        <Tabs.List className={chatClasses['chat-tabs']} aria-labelledby={agent ? 'chat-agent-title' : 'chat-title'}>
          <Tabs.Tab ref={chatTab} className={chatClasses['chat-tab']} value="chat" leftSection={<MessageSquare size={15} aria-hidden="true" />}>
            {t('chat.title')}
          </Tabs.Tab>
          <Tabs.Tab ref={logTab} className={chatClasses['chat-tab']} value="log" leftSection={<List size={16} aria-hidden="true" />}>
            {t('chat.log')}
          </Tabs.Tab>
          {!agent && agents.length > 0 && (
            <Tabs.Tab className={chatClasses['chat-tab']} value="agents" leftSection={<Bot size={16} aria-hidden="true" />}>
              {t('chat.agents')}
            </Tabs.Tab>
          )}
          {pluginContext && pluginTabs.map(({ id, title }) => <Tabs.Tab key={id} value={id}
            className={`${chatClasses['chat-tab']} ${chatClasses['chat-plugin-tab']}`}>
            <bdi>{pluginText(title)}</bdi>
          </Tabs.Tab>)}
        </Tabs.List>
        {chat && !agent && <ChatActions key={chat.id} chat={chat} locked={locked} surface="chat" onOpenLog={() => openLog(chat.id)}
          realm={realm ? { id: realm.id, title: realm.title, disabled: realms.disabled(realm.id), onOpen: () => realms.open(realm.id) } : undefined} />}
      </header>
      <div className={chatClasses['chat-header-extras']}>
        {(missing || loadError || saveError) && (
          <div className={chatClasses['chat-status']}>
            {missing && <p role="alert">{t('chat.deletedElsewhere')}</p>}
            {(loadError || saveError) && <>
              <p role="alert">{t(`error.${loadError ?? saveError!}`)}</p>
              <Button type="button" size="compact-sm" variant="default" disabled={loading} onClick={loadError ? retryLoad : retrySave}>
                {t(loadError || saveError === 'chat_conflict' ? 'common.retryLoad' : 'chat.retrySave')}
              </Button>
            </>}
          </div>
        )}
        {visible && pluginContext && <UiSlot key={chatId} name="chat.banner" className={chatClasses['chat-banner']} context={pluginContext} />}
      </div>
      <Tabs.Panel className={chatClasses['chat-conversation-pane']} value="chat">
        <div className={chatClasses['chat-conversation']} hidden={Boolean(agent)}>
          {rows.length ? (
            <ChatHistory key={chatId} ref={history} messages={rows} renderMessage={renderMessage} />
          ) : <p className={chatClasses['chat-empty']}>{loading ? t('chat.loading') : chatId && t('chat.empty')}</p>}
          <ChatComposer active={conversationVisible} menu={conversationVisible && <ChatMenu key={chatId} chatId={chatId} title={chat?.title}
            presentation={{ value: presentationId, select: (value) => setPresentations((current) => ({ ...current, [chatId]: value })) }}
            hasMessages={Boolean(rows.length)} scrollToStart={() => history.current?.scrollToStart()}
            scrollToEnd={() => history.current?.scrollToEnd()} />} />
          <ChatPortraits side={side} portraits={portraits} onClose={closePortrait} />
        </div>
        {agent && <AgentConversation key={agent.key} agent={agent} turns={agentTurns} visible={activeTab === 'chat'} onSelect={selectAgent} />}
      </Tabs.Panel>
      <Tabs.Panel className={logClasses['chat-log-pane']} value="log">
        <div className={chatClasses['chat-primary-log']} hidden={Boolean(agent)}>
          <ChatLog key={chatId} chatId={chatId} visible={logVisible && !agent} entries={entries} messages={messages} gmMode={gmMode} onOpenAgent={selectAgent}
            liveReply={logVisible && !agent && replyId !== null ? rows.at(-1) : undefined} />
        </div>
        {agent && <ChatLogView key={agent.key} visible={logVisible} turns={logVisible ? agentTurns : []} emptyMessage={t('chat.logEmpty')}
          onOpenAgent={selectAgent} slotContext={{ chatId, agentKey: agent.key }} />}
      </Tabs.Panel>
      {!agent && agents.length > 0 && (
        <Tabs.Panel className={chatClasses['chat-agents-pane']} value="agents">
          <ChatAgents agents={agents} onSelect={selectAgent} />
        </Tabs.Panel>
      )}
      {pluginContext && pluginTabs.map((tab) => <Tabs.Panel key={tab.id} value={tab.id}
        className={chatClasses['chat-plugin-pane']} data-plugin-slot="chat.tabs">
        {visible && activeTab === tab.id && <UiSlotView key={chatId} name="chat.tabs" entry={tab} context={pluginContext}
          loading={<output>{t('common.loading')}</output>} fallback={<p role="alert">{t('error.module_load_failed')}</p>} />}
      </Tabs.Panel>)}
      <output className={chatClasses['chat-sr-only']}>{announcement && t(announcement)}</output>

      <ChatManagementDialog surface="chat" />
      <ChatVariablesDialog />
      <ChatMemoryDialog onOpenSource={(id) => {
        setAgentView(undefined);
        setSelectedTab({ entry, value: 'chat' });
        requestAnimationFrame(() => {
          history.current?.scrollToMessage(id);
          history.current?.focus();
        });
      }} />
      <DiscardChangesDialog {...realms.confirmation} />

      <Modal opened={Boolean(dialog)} onClose={() => setDialog(undefined)} onExitTransitionEnd={() => {
        if (!focusAfterDelete.current) return;
        focusAfterDelete.current = false;
        if (history.current) history.current.focus();
        else title.current?.focus({ preventScroll: true });
      }}
        title={dialog?.kind === 'delete' ? t('chat.deleteMessage') : t('chat.image')}
        size={dialog?.kind === 'preview' ? 'xl' : 'md'} centered closeButtonProps={{ 'aria-label': t('common.close') }}>
        {dialog?.kind === 'preview' && <div data-chat-preview><ChatPicture image={dialog.image} /></div>}
        {dialog?.kind === 'delete' && (
          <>
            <p>{t('chat.deleteWarning')}</p>
            <Group justify="flex-end" mt="md">
              <Button type="button" variant="default" data-autofocus onClick={() => setDialog(undefined)}>{t('common.cancel')}</Button>
              <Button type="button" color="red" disabled={locked} onClick={() => removeMessage(dialog.message)}>{t('common.delete')}</Button>
            </Group>
          </>
        )}
      </Modal>
    </Tabs>
  );
}
