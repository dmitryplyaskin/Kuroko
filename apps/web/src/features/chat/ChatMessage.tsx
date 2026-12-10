import { useI18n } from '../../shared/i18n/i18n';
import type { MessageActionContext } from '@kuroko/plugin-sdk';
import { chatMessageText, type ChatRealm, type ChatReplyVariants, type ChatReplyVariantSelection, type ChatToolCall } from '@kuroko/contracts/chat';
import { isSubagentTool, readSubagentName, readSubagentResultName, scratchpadToolId } from '@kuroko/contracts/tools';
import { Button, Menu, VisuallyHidden } from '@mantine/core';
import { Bot, Check, ChevronLeft, ChevronRight, Copy, Ellipsis, Globe, LoaderCircle, Pencil, RotateCw, Trash2 } from 'lucide-react';
import { memo, Suspense, useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useModuleExtensions } from '../../modules/ModuleExtensions';
import { UiSlot } from '../../modules/UiSlot';
import { ViewErrorBoundary } from '../../modules/ViewErrorBoundary';
import type { ErrorCode } from '../../shared/http/api';
import { notify } from '../../shared/notifications/notifications';
import { activityObject } from './ChatActivity';
import { ChatText } from './ChatText';
import { defaultMessagePresentation, originalMessagePresentation, type MessagePresentationControl } from './extensions';
import type { ChatPortrait } from './ChatPortraits';
import { ScratchpadNote } from './ScratchpadNote';
import { displayMessageBlocks, type ActiveSubagent, type ChatImage, type Message, type ReplyPhase } from './message';
import type { MessageAction } from './messageActions';
import chatClasses from './Chat.module.css';

type PortraitControls = {
  activePortrait?: ChatPortrait;
  onAvatarToggle?: (role: Message['role'], portrait: ChatPortrait, trigger: HTMLButtonElement) => void;
};

export function ChatMessageFrame({ role, author, avatar, avatarFallback, startTitle, time, edited, image, actions, heading: Heading = 'h2', children,
  activePortrait, onAvatarToggle,
}: PortraitControls & {
  role: Message['role']; author: string; avatar?: string; avatarFallback?: ReactNode; startTitle?: string;
  time?: number; edited?: boolean; image?: boolean; actions?: ReactNode; heading?: 'h2' | 'h3'; children: ReactNode;
}) {
  const { locale, t, clock, date } = useI18n();
  const title = useId();
  const [failedAvatar, setFailedAvatar] = useState<string>();
  const fallback = avatarFallback ?? (role === 'assistant' ? <Bot size={19} strokeWidth={1.8} /> : Array.from(author)[0]?.toLocaleUpperCase(locale));
  const src = avatar !== failedAvatar ? avatar : undefined;
  const avatarClass = ['icon-tile', 'account-avatar', chatClasses['chat-avatar']].join(' ');
  const avatarImage = src ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailedAvatar(src)} /> : fallback;
  const portraitActive = activePortrait?.src === src && activePortrait?.author === author;
  const portraitLabel = src && onAvatarToggle ? t('chat.portraitFor', { name: author }) : undefined;
  const timestamp = time !== undefined && <time dateTime={new Date(time).toISOString()} title={date.format(time)}>{clock.format(time)}</time>;
  return (
    <article className={chatClasses['chat-message']} data-author={role} data-image={image || undefined} aria-labelledby={title}>
      {src && onAvatarToggle
        ? <button type="button" className={avatarClass} aria-label={portraitLabel} aria-pressed={portraitActive}
          title={portraitLabel} onClick={(event) => onAvatarToggle(role, { author, src }, event.currentTarget)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && portraitActive) {
              event.preventDefault();
              onAvatarToggle(role, { author, src }, event.currentTarget);
            }
          }}>{avatarImage}</button>
        : <span className={avatarClass} aria-hidden="true">{avatarImage}</span>}
      <div className={chatClasses['chat-message-body']}>
        <header className={chatClasses['chat-message-header']}>
          {role === 'user' && timestamp}
          <Heading id={title}><bdi>{author}</bdi></Heading>
          {role === 'assistant' && timestamp}
          {startTitle && <bdi className={chatClasses['chat-start-title']}>{startTitle}</bdi>}
          {edited && <span className={chatClasses['chat-edited']}>{t('chat.edited')}</span>}
        </header>
        <div data-chat-content>{children}</div>
        {actions}
      </div>
    </article>
  );
}

export function ChatPicture({ image }: { image: ChatImage }) {
  const { t } = useI18n();
  const file = 'file' in image ? image.file : undefined;
  const [failed, setFailed] = useState(false);
  const setFileSource = useCallback((element: HTMLImageElement | null) => {
    if (!file || !element) return;
    const url = URL.createObjectURL(file);
    element.src = url;
    return () => {
      element.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
  }, [file]);

  if (failed) return <span className={chatClasses['chat-image-error']}>{t('error.image_load_failed')}</span>;
  if ('file' in image) {
    return <img ref={setFileSource} alt={image.file.name} className={chatClasses['chat-file-image']} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
  }
  return <img src={image.src} alt={image.alt} width={image.width} height={image.height} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

function ToolCalls({ calls }: { calls: ChatToolCall[] }) {
  const { t } = useI18n();
  return (
    <ul className={chatClasses['chat-tool-calls']} aria-label={t('chat.toolCalls')}>
      {calls.map((call) => {
        if (call.name === scratchpadToolId) return <li key={call.id}>
          <ScratchpadNote text={call.arguments.text} error={call.isError ? call.result : undefined} />
        </li>;
        const subagent = isSubagentTool(call.name);
        const name = subagent ? readSubagentResultName(call.result) ?? readSubagentName(call.arguments.name) : undefined;
        const trace = subagent ? activityObject(call.result) : undefined;
        const result = trace && Array.isArray(trace.toolCalls)
          ? { ...trace, toolCalls: trace.toolCalls.filter((entry) => activityObject(entry)?.name !== scratchpadToolId) }
          : call.result;
        return <li key={call.id}>
          <details className={chatClasses['chat-tool-call']}>
            <summary>
              <code>{call.name}</code>{name && <> <bdi>{name}</bdi></>}{' '}
              <span className={chatClasses['chat-tool-status']} data-error={call.isError || undefined}>
                {t(call.isError ? 'chat.toolFailed' : 'chat.toolSucceeded')}
              </span>
            </summary>
            <dl>
              <dt>{t('chat.toolArguments')}</dt>
              <dd><pre>{JSON.stringify(call.arguments, null, 2)}</pre></dd>
              <dt>{t('chat.toolResult')}</dt>
              <dd><pre>{JSON.stringify(result, null, 2)}</pre></dd>
            </dl>
          </details>
        </li>;
      })}
    </ul>
  );
}

function ReplyVariants({ variants: { index, total }, locked, realmStart, select }: {
  variants: ChatReplyVariants; locked?: boolean; realmStart?: boolean; select: (index: number) => void;
}) {
  const { t, number } = useI18n();
  const label = { current: number.format(index + 1), total: number.format(total) };
  const previousDisabled = Boolean(locked || index === 0);
  const nextDisabled = Boolean(locked || index === total - 1);
  const previous = t(realmStart ? 'chat.previousRealmStart' : 'chat.previousReplyVariant');
  const next = t(realmStart ? 'chat.nextRealmStart' : 'chat.nextReplyVariant');
  return (
    <span className={chatClasses['chat-reply-variants']}>
      <button type="button" className="icon-button" aria-label={previous} title={previous} aria-disabled={previousDisabled}
        onClick={() => { if (!previousDisabled) select(index - 1); }}>
        <ChevronLeft size={16} aria-hidden="true" />
      </button>
      <span aria-hidden="true">{label.current} / {label.total}</span>
      <output className={chatClasses['chat-sr-only']}>{t(realmStart ? 'chat.realmStartPosition' : 'chat.replyVariantPosition', label)}</output>
      <button type="button" className="icon-button" aria-label={next} title={next} aria-disabled={nextDisabled}
        onClick={() => { if (!nextDisabled) select(index + 1); }}>
        <ChevronRight size={16} aria-hidden="true" />
      </button>
    </span>
  );
}

type Props = PortraitControls & {
  message: Message;
  username: string;
  userAvatar?: string;
  realm?: ChatRealm;
  phase?: ReplyPhase;
  activeSubagents?: readonly ActiveSubagent[];
  locked?: boolean;
  editor?: { texts: readonly string[]; canSave: boolean; error?: ErrorCode | null };
  chatId?: string;
  presentationActive?: boolean;
  presentationId?: string;
  expandedReasoning?: ReadonlySet<string | undefined>;
  onToggleReasoning: (id: number, afterToolCallId: string | undefined, open: boolean) => void;
  onEdit: (id: number) => void;
  onDraftChange: (id: number, index: number, value: string) => void;
  onCancelEdit: () => void;
  onSaveEdit: (id: number) => void;
  onSaveOriginalEdit?: (id: number) => void;
  onRegenerate?: (id: number) => void;
  variants?: ChatReplyVariants;
  onSelectVariant?: (selection: ChatReplyVariantSelection) => void;
  onDelete: (message: Message) => void;
  onPreview: (image: ChatImage) => void;
};

export const ChatMessage = memo(function ChatMessage(props: Props) {
  const { chatId, message, phase, editor, presentationActive = true, presentationId = defaultMessagePresentation } = props;
  const presentations = useModuleExtensions('chat.message.presentation');
  const slot = presentationId === originalMessagePresentation ? undefined
    : presentations.find(({ id }) => id === presentationId) ?? presentations[0];
  const blocks = displayMessageBlocks(message);
  const moveFocusRef = useRef(false);
  const original = <ChatMessageBody {...props} blocks={blocks} moveFocusRef={moveFocusRef} />;
  if (!slot || !chatId || editor) return original;
  const { View } = slot;
  return <ViewErrorBoundary key={`${slot.id}:${chatId}:${message.id}`} fallback={original}
    onError={(error) => console.error('chat_message_presentation_failed', { id: slot.id, error })}>
    <Suspense fallback={original}>
      <View chatId={chatId} message={message} ready={!phase} active={presentationActive}
        texts={blocks.flatMap((block) => block.kind === 'text' ? [block.text] : [])}
        render={(texts, control) => <ChatMessageBody {...props} blocks={blocks} moveFocusRef={moveFocusRef} displayedTexts={texts} control={control} />} />
    </Suspense>
  </ViewErrorBoundary>;
});

function ChatMessageBody({
  chatId, presentationActive, message, username, userAvatar, realm, phase, activeSubagents, locked, editor, expandedReasoning, onToggleReasoning,
  onEdit, onDraftChange, onSaveEdit, onSaveOriginalEdit, onCancelEdit, onRegenerate, variants, onSelectVariant, onDelete, onPreview, activePortrait, onAvatarToggle,
  blocks: sourceBlocks, displayedTexts, control, moveFocusRef,
}: Props & { moveFocusRef: RefObject<boolean>; blocks: ReturnType<typeof displayMessageBlocks>; displayedTexts?: readonly string[]; control?: MessagePresentationControl }) {
  const { t, number, pluginText } = useI18n();
  const { id, time, image, edited } = message;
  const text = chatMessageText(message);
  const assistant = message.role === 'assistant';
  const author = assistant ? realm?.title ?? t('common.model') : message.author?.name ?? username;
  const realmAvatar = realm?.hasAvatar ? `/api/realms/${encodeURIComponent(realm.id)}/avatar` : undefined;
  const editing = editor !== undefined;
  const actions = useModuleExtensions('chat.message.actions');
  const actionContext: MessageActionContext = { text, chatId: chatId || null, messageId: id, role: message.role };
  const visibleActions = actions.filter((action) => {
    try {
      return action.isVisible?.(actionContext) ?? true;
    } catch {
      return false;
    }
  });
  const copyAction = visibleActions.find((action) => action.placement === 'copy');
  const menuActions = visibleActions.filter((action) => action !== copyAction);
  const menuControl = control?.placement === 'menu' ? control : undefined;
  const toolbar = useRef<HTMLDivElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const editInput = useRef<HTMLTextAreaElement>(null);
  const editFormId = useId();
  const reasoningId = useId();

  useLayoutEffect(() => {
    if (!moveFocusRef.current) return;
    moveFocusRef.current = false;
    if (!editing) {
      (editButton.current?.disabled ? toolbar.current : editButton.current)?.focus({ preventScroll: true });
      return;
    }
    const input = editInput.current;
    input?.focus({ preventScroll: true });
    input?.setSelectionRange(input.value.length, input.value.length);
    input?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [editing, moveFocusRef]);

  function cancelEdit() {
    moveFocusRef.current = true;
    onCancelEdit();
  }

  async function runAction(action: MessageAction) {
    try {
      await action.run(action === copyAction && displayedTexts ? { ...actionContext, text: displayedTexts.join('') } : actionContext);
    } catch {
      notify({ tone: 'error', ...(typeof action.label === 'string' ? { title: action.label } : {}), message: 'error.message_action_failed' });
    }
  }

  function toggleReasoning(button: HTMLButtonElement, afterToolCallId: string | undefined, open: boolean) {
    onToggleReasoning(id, afterToolCallId, !open);
    if (open) return;
    requestAnimationFrame(() => {
      // Let the virtualizer apply the expanded row height before revealing its toggle.
      requestAnimationFrame(() => {
        if (button.isConnected && button.getAttribute('aria-expanded') === 'true') {
          button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      });
    });
  }

  const blocks = [...sourceBlocks];
  if (editing && !blocks.some((block) => block.kind === 'text')) blocks.push({ kind: 'text', text: '' });
  const content: ReactNode[] = [];
  let textIndex = 0;
  for (const block of blocks) {
    if (block.kind === 'reasoning') {
      const { afterToolCallId } = block;
      const open = expandedReasoning?.has(afterToolCallId) ?? false;
      const active = phase === 'reasoning' && afterToolCallId === message.reasoningBlocks?.at(-1)?.afterToolCallId;
      const key = afterToolCallId === undefined ? 'reasoning-first' : `reasoning-after-${afterToolCallId}`;
      const bodyId = `${reasoningId}-${key}`;
      content.push(
        <div key={key}>
          <button type="button" className={chatClasses['chat-reasoning-toggle']} aria-expanded={open} aria-controls={bodyId}
            onClick={(event) => toggleReasoning(event.currentTarget, afterToolCallId, open)}>
            <ChevronRight size={16} aria-hidden="true" />
            {active ? t('chat.reasoningPending') : t('chat.reasoning')}
          </button>
          <div id={bodyId} className={chatClasses['chat-reasoning-body']} hidden={!open}>{open && <ChatText>{block.text}</ChatText>}</div>
        </div>,
      );
      continue;
    }
    if (block.kind === 'tools') {
      content.push(<ToolCalls key={`calls-${block.calls[0]!.id}`} calls={block.calls} />);
      continue;
    }
    const index = textIndex++;
    const draft = editor?.texts[index];
    if (!block.text.trim() && !editor) continue;
    content.push(
      <div key={`text-${index}`} className={chatClasses['chat-message-text']} data-draft={draft}>
        <ChatText user={!assistant}>{displayedTexts?.[index] ?? block.text}</ChatText>
        {editor && <textarea ref={index === 0 ? editInput : undefined} form={editFormId} rows={1} className={chatClasses['chat-editor-input']}
          aria-label={editor.texts.length === 1 ? t('chat.messageText') : t('chat.messageTextPart', { number: number.format(index + 1) })}
          value={draft} readOnly={locked} onChange={(event) => onDraftChange(id, index, event.currentTarget.value)} onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape') {
              event.preventDefault();
              cancelEdit();
            } else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }} />}
      </div>
    );
  }
  const copyLabel = pluginText(copyAction?.label ?? 'chat.copy');
  const ellipsis = <Ellipsis size={17} aria-hidden="true" />;
  const slotContext = chatId && presentationActive !== false && !editor
    ? { chatId, messageId: id, role: message.role, text, ready: !phase } : null;

  return (
    <ChatMessageFrame role={message.role} author={author} avatar={assistant ? realmAvatar : userAvatar}
      activePortrait={activePortrait} onAvatarToggle={onAvatarToggle}
      avatarFallback={assistant && realm ? <Globe size={19} strokeWidth={1.8} /> : undefined} startTitle={message.realmStart?.title}
      time={time} edited={edited} image={Boolean(image)}
      actions={editor ? (
        <form id={editFormId} className={chatClasses['chat-editor-actions']} onSubmit={(event) => {
          event.preventDefault();
          if (!editor.canSave) return;
          moveFocusRef.current = true;
          onSaveEdit(id);
        }}>
          <Button type="button" variant="subtle" size="compact-sm" onClick={cancelEdit}>{t('common.cancel')}</Button>
          <Button type="submit" size="compact-sm" disabled={!editor.canSave}>{t('common.save')}</Button>
          {editor.error && <>
            <p role="alert">{t(`error.${editor.error}`)}</p>
            {onSaveOriginalEdit && <Button type="button" variant="default" size="compact-sm" disabled={!editor.canSave}
              onClick={() => { moveFocusRef.current = true; onSaveOriginalEdit(id); }}>{t('chat.saveOriginal')}</Button>}
          </>}
        </form>
      ) : !phase && (
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- This groups message commands outside the editor form.
        <div ref={toolbar} className={chatClasses['chat-message-actions']} role="group" aria-label={t('chat.actions', { author })} tabIndex={-1}>
          {control?.placement === 'toolbar' && <button type="button" className={control.active ? `icon-button ${chatClasses['chat-presentation-active']}` : 'icon-button'}
            aria-label={control.label} title={control.title} aria-pressed={control.active} disabled={control.disabled} onClick={control.run}>
            {control.icon}
          </button>}
          <button type="button" className="icon-button" aria-label={copyLabel} title={copyLabel} disabled={!copyAction}
            onClick={copyAction && (() => void runAction(copyAction))}>
            <Copy size={16} aria-hidden="true" />
          </button>
          <button ref={editButton} type="button" className="icon-button" aria-label={t('chat.edit')} title={t('chat.edit')}
            disabled={locked} onClick={() => {
              moveFocusRef.current = true;
              onEdit(id);
            }}>
            <Pencil size={16} aria-hidden="true" />
          </button>
          {onRegenerate && (
            <button type="button" className="icon-button" aria-label={t('chat.regenerate')} title={t('chat.regenerate')}
              disabled={locked} onClick={() => onRegenerate(id)}>
              <RotateCw size={16} aria-hidden="true" />
            </button>
          )}
          <button type="button" className={['icon-button', chatClasses['chat-message-delete']].join(' ')} aria-label={t('common.delete')} title={t('common.delete')}
            disabled={locked} onClick={() => onDelete(message)}>
            <Trash2 size={16} aria-hidden="true" />
          </button>
          {slotContext && <UiSlot name="chat.message.toolbar" inline className={chatClasses['chat-message-toolbar-slot']}
            context={{ ...slotContext, locked: Boolean(locked) }} />}
          {menuActions.length || menuControl ? (
            <Menu position="bottom-end" transitionProps={{ duration: 0 }}>
              <Menu.Target>
                <button type="button" className={menuControl?.active ? `icon-button ${chatClasses['chat-presentation-active']}` : 'icon-button'}
                  aria-label={t('chat.moreActions')} title={t('chat.moreActions')}>{ellipsis}</button>
              </Menu.Target>
              <Menu.Dropdown>
                {menuControl && <Menu.CheckboxItem checked={menuControl.active} closeMenuOnClick
                  classNames={{ itemIndicator: chatClasses['chat-presentation-indicator'] }}
                  rightSection={menuControl.active ? <Check size={16} aria-hidden="true" /> : menuControl.icon}
                  className={chatClasses['chat-presentation-menu']} disabled={menuControl.disabled} title={menuControl.title} onChange={menuControl.run}>
                  {menuControl.label}
                </Menu.CheckboxItem>}
                {menuActions.map((action) => <Menu.Item key={action.id} onClick={() => void runAction(action)}>{pluginText(action.label)}</Menu.Item>)}
              </Menu.Dropdown>
            </Menu>
          ) : <button type="button" className="icon-button" aria-label={t('chat.moreActions')} title={t('chat.moreActions')} disabled>{ellipsis}</button>}
          {variants && onSelectVariant && <ReplyVariants variants={variants} locked={locked} realmStart={Boolean(message.realmStart)}
            select={(index) => onSelectVariant({ replyId: id, index })} />}
          {control?.error && <VisuallyHidden role="alert">{control.error}</VisuallyHidden>}
        </div>
      )}>
      {content.length > 0 && <div className={chatClasses['chat-message-blocks']}>{content}</div>}
      {phase === 'answer' && !blocks.some((block) => block.kind !== 'reasoning') && <p className={chatClasses['chat-typing']}>{t('chat.answering')}</p>}
      {activeSubagents?.map(({ id, name }) => (
        <p key={id} className={[chatClasses['chat-tool-call'], chatClasses['chat-subagent-progress']].join(' ')}>
          <LoaderCircle size={16} className={chatClasses['chat-subagent-spinner']} aria-hidden="true" />
          {name ? t('chat.namedSubagentWorking', { name }) : t('chat.subagentWorking')}
        </p>
      ))}
      {image && (
        <button type="button" className={chatClasses['chat-picture']} aria-label={t('chat.openImage')} onClick={() => onPreview(image)}>
          <ChatPicture image={image} />
        </button>
      )}
      {slotContext && <UiSlot name="chat.message.footer" inline className={chatClasses['chat-message-extension']} context={slotContext} />}
    </ChatMessageFrame>
  );
}
