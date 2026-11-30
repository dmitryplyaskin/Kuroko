import { useI18n } from '../../shared/i18n/i18n';
import { Button, Textarea } from '@mantine/core';
import { ArrowUp, Square } from 'lucide-react';
import { useUnit } from 'effector-react';
import { useRef, type ReactNode, type SubmitEvent } from 'react';
import { $toolSettingsLoadFailed, toolSettingsRetried } from '../tools/model';
import {
  $chatError, $chatCanSend, $chatDraft, $chatTokenCount, $replyId,
  chatDraftChanged, chatSendRequested, chatStopRequested,
} from './model';
import chatClasses from './Chat.module.css';

export function ChatComposer({ menu }: { menu: ReactNode }) {
  const { t, number } = useI18n();
  const { draft, error, canSend, countState, replyId, toolsLoadFailed, retryTools, setDraft, send, stop } = useUnit({
    draft: $chatDraft, error: $chatError, canSend: $chatCanSend, replyId: $replyId,
    toolsLoadFailed: $toolSettingsLoadFailed, retryTools: toolSettingsRetried,
    setDraft: chatDraftChanged, send: chatSendRequested, stop: chatStopRequested,
    countState: $chatTokenCount,
  });
  const textarea = useRef<HTMLTextAreaElement>(null);
  function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSend) return;
    send();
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
        {menu}
        <form className={chatClasses['chat-composer-box']} onSubmit={submit}>
          <Textarea
            ref={textarea}
            aria-label={t('chat.message')}
            placeholder={t('chat.message')}
            variant="unstyled"
            classNames={{ input: chatClasses['chat-composer-input'] }}
            autosize minRows={1} maxRows={6}
            value={draft}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
          />
          {replyId !== null ? (
            <button type="button" className={['icon-button', chatClasses['chat-send-button']].join(' ')} data-stop aria-label={t('chat.stop')} title={t('chat.stop')}
              onClick={() => {
                stop();
                textarea.current?.focus({ preventScroll: true });
              }}>
              <Square size={14} aria-hidden="true" />
            </button>
          ) : (
            <button type="submit" className={['icon-button', chatClasses['chat-send-button']].join(' ')} disabled={!canSend} aria-label={t('chat.send')} title={t('chat.send')}>
              <ArrowUp size={19} aria-hidden="true" />
            </button>
          )}
        </form>
        <output className={chatClasses['chat-token-count']} aria-live="off">
          {countState?.status === 'loading' && t('chat.countingTokens')}
          {(countState?.status === 'error' || count?.kind === 'unavailable') && t('chat.tokenCountUnavailable')}
          {tokenSummary}
        </output>
        {toolsLoadFailed && <div className={chatClasses['chat-status']}>
          <p role="alert">{t('chat.toolsLoadFailed')}</p>
          <Button type="button" size="compact-sm" variant="default" onClick={retryTools}>{t('common.retryLoad')}</Button>
        </div>}
        {error && <p className={chatClasses['chat-input-error']} role="alert">{t(`error.${error}`)}</p>}
      </div>
    </footer>
  );
}
