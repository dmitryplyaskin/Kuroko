import { useI18n } from '../../shared/i18n/i18n';
import { Button, Textarea } from '@mantine/core';
import { ArrowUp, Square, Undo2 } from 'lucide-react';
import { useUnit } from 'effector-react';
import { useId, useRef, type ReactNode, type SubmitEvent } from 'react';
import { UiSlot } from '../../modules/UiSlot';
import { $activeSession } from '../../platform/session/model';
import { $toolSettingsLoadFailed, toolSettingsRetried } from '../tools/model';
import { useChatInputTransforms } from './extensions';
import { $chatStatus } from './chatStatusModel';
import {
  $chatError, $chatCanSend, $chatCanTranslateDraft, $chatDraft, $chatTokenCount, $replyId, $chatPreparingInput, $chatPreparationError,
  $chatPreparingDraft, $chatDraftTranslation, $chatDraftPreviewError, chatDraftTranslationRequested, chatDraftRestored,
  $chatId, $chatCanAppendToDraft, chatDraftAppendRequested, chatDraftChanged, chatSendRequested, chatPreparedSendRequested, chatStopRequested,
} from './model';
import chatClasses from './Chat.module.css';

export function ChatComposer({ menu, active }: { menu: ReactNode; active: boolean }) {
  const { t, number, pluginText } = useI18n();
  const { automatic, preview, loading, unavailable } = useChatInputTransforms();
  const { connectionIssue } = useUnit($chatStatus);
  const { draft, error, canSend, canTranslateDraft, countState, replyId, preparing, previewing, draftTranslation, previewError,
    preparationError, toolsLoadFailed, retryTools, setDraft, send, prepare, translateDraft, restoreDraft, stop, session, chatId, canAppend, append } = useUnit({
    draft: $chatDraft, error: $chatError, canSend: $chatCanSend, canTranslateDraft: $chatCanTranslateDraft, replyId: $replyId,
    toolsLoadFailed: $toolSettingsLoadFailed, retryTools: toolSettingsRetried,
    setDraft: chatDraftChanged, send: chatSendRequested, prepare: chatPreparedSendRequested, stop: chatStopRequested,
    preparing: $chatPreparingInput, preparationError: $chatPreparationError,
    previewing: $chatPreparingDraft, draftTranslation: $chatDraftTranslation, previewError: $chatDraftPreviewError,
    translateDraft: chatDraftTranslationRequested, restoreDraft: chatDraftRestored,
    countState: $chatTokenCount,
    session: $activeSession, chatId: $chatId, canAppend: $chatCanAppendToDraft, append: chatDraftAppendRequested,
  });
  const textarea = useRef<HTMLTextAreaElement>(null);
  const sendDisabled = Boolean(connectionIssue) || !canSend || (!draftTranslation && (loading || unavailable));
  const formId = useId();
  const slotContext = active && session && chatId ? {
    chatId, draftLength: draft.length, canAppend, appendText: (text: string) => append({ session, chatId, text }),
  } : null;
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sendDisabled) return;
    if (automatic && !draftTranslation) prepare(automatic);
    else send();
    textarea.current?.focus({ preventScroll: true });
  }
  const count = countState?.status === 'ready' ? countState.count : undefined;
  const tokenSummary = count && count.kind !== 'unavailable' ? [
    t('chat.tokenCountSummary', { count: (count.kind === 'estimate' ? '≈' : '') + number.format(count.inputTokens) }),
    count.contextTokens == null ? null : t('chat.tokenCountLimit', { count: number.format(count.contextTokens) }),
    count.draftTokens == null ? null : t('chat.tokenCountDraft', { count: number.format(count.draftTokens) }),
  ].filter(Boolean).join(' · ') : undefined;

  return (
    <footer className={chatClasses['chat-footer']}>
      <div className={[chatClasses['chat-composer'], chatClasses['chat-column']].join(' ')}>
        {slotContext && <UiSlot key={`composer-slot:${chatId}`} name="chat.composer" inline
          className={chatClasses['chat-composer-extension']} context={slotContext} />}
        {menu}
        <div className={chatClasses['chat-composer-box']}>
          <form id={formId} onSubmit={submit}>
            <Textarea
              ref={textarea}
              aria-label={t('chat.message')}
              placeholder={t('chat.message')}
              variant="unstyled"
              classNames={{ input: chatClasses['chat-composer-input'] }}
              autosize minRows={1} maxRows={6}
              value={draft}
              readOnly={preparing || previewing}
              onChange={(event) => setDraft(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
            />
          </form>
          <div className={chatClasses['chat-composer-buttons']}>
            {replyId === null && !preparing && !previewing && (draftTranslation ? (
              <button type="button" className={['icon-button', chatClasses['chat-draft-action']].join(' ')} data-translated aria-label={t('chat.restoreDraft')} title={t('chat.restoreDraft')}
                onClick={() => { restoreDraft(); textarea.current?.focus({ preventScroll: true }); }}>
                <Undo2 size={18} aria-hidden="true" />
              </button>
            ) : preview && (
              <button type="button" className={['icon-button', chatClasses['chat-draft-action']].join(' ')} disabled={!canTranslateDraft}
                aria-label={pluginText(preview.label)} title={pluginText(preview.label)}
                onClick={() => { translateDraft(preview); textarea.current?.focus({ preventScroll: true }); }}>
                <preview.Icon size={18} aria-hidden />
              </button>
            ))}
            {slotContext && <UiSlot key={chatId} name="chat.composer.actions" inline
              className={chatClasses['chat-composer-actions-slot']} context={slotContext} />}
            {replyId !== null || preparing || previewing ? (
              <button type="button" className={['icon-button', chatClasses['chat-send-button']].join(' ')} data-stop aria-label={t('chat.stop')} title={t('chat.stop')}
                onClick={() => {
                  stop();
                  textarea.current?.focus({ preventScroll: true });
                }}>
                <Square size={14} aria-hidden="true" />
              </button>
            ) : (
              <button type="submit" form={formId} className={['icon-button', chatClasses['chat-send-button']].join(' ')}
                disabled={sendDisabled} aria-label={t('chat.send')} title={t('chat.send')}>
                <ArrowUp size={19} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        {slotContext && <UiSlot key={`composer-footer:${chatId}`} name="chat.composer.footer" inline
          className={chatClasses['chat-composer-footer-slot']} context={slotContext} />}
        {(preparing || previewing) && <output className={chatClasses['chat-token-count']}>{t('chat.preparingInput')}</output>}
        {previewError && <p className={chatClasses['chat-input-error']} role="alert">{t(`error.${previewError}`)}</p>}
        {(preparationError || unavailable) && <div className={chatClasses['chat-status']}>
          <p role="alert">{preparationError ? t(`error.${preparationError}`) : t('chat.inputSettingsUnavailable')}</p>
          {preparationError && automatic && !draftTranslation && <Button type="button" size="compact-sm" variant="default" disabled={!canSend}
            onClick={() => prepare(automatic)}>{t('common.retry')}</Button>}
          {!draftTranslation && <Button type="button" size="compact-sm" variant="default" disabled={Boolean(connectionIssue) || !canSend} onClick={() => send()}>{t('chat.sendOriginal')}</Button>}
        </div>}
        {connectionIssue ? <div className={chatClasses['chat-setup']}>
          <span>{t(connectionIssue === 'missing_key' ? 'chat.setupKey' : 'chat.setupPreset')}</span>
          <a href="#settings/connection">{t('home.configureConnection')}</a>
        </div> : <output className={chatClasses['chat-token-count']} aria-live="off">
          {countState?.status === 'loading' && t('chat.countingTokens')}
          {(countState?.status === 'error' || count?.kind === 'unavailable') && t('chat.tokenCountUnavailable')}
          {tokenSummary}
        </output>}
        {toolsLoadFailed && <div className={chatClasses['chat-status']}>
          <p role="alert">{t('chat.toolsLoadFailed')}</p>
          <Button type="button" size="compact-sm" variant="default" onClick={retryTools}>{t('common.retryLoad')}</Button>
        </div>}
        {error && error !== connectionIssue && error !== 'prompt_template_invalid' &&
          <p className={chatClasses['chat-input-error']} role="alert">{t(`error.${error}`)}</p>}
      </div>
    </footer>
  );
}
