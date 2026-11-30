import type { JsonValue } from '@kuroko/contracts/llm';
import { useState } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import chatClasses from './Chat.module.css';

export function ScratchpadNote({ text, error }: { text: JsonValue | undefined; error?: JsonValue }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <details className={chatClasses['chat-tool-call']} onToggle={(event) => {
      const details = event.currentTarget;
      setOpen(details.open);
      if (!details.open) return;
      requestAnimationFrame(() => {
        // The chat may resize and scroll its virtual row after the note appears.
        requestAnimationFrame(() => {
          if (details.isConnected && details.open) details.firstElementChild?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
      });
    }}>
      <summary>
        {t('tools.scratchpad')}{' '}
        <span className={chatClasses['chat-scratchpad-show']}>{t('chat.showScratchpad')}</span>
        <span className={chatClasses['chat-scratchpad-hide']}>{t('chat.hideScratchpad')}</span>
        {error !== undefined && <span className={chatClasses['chat-tool-status']} data-error>{t('chat.toolFailed')}</span>}
      </summary>
      {open && <div className={chatClasses['chat-scratchpad-body']}>
        {typeof text === 'string' && <pre dir="auto">{text}</pre>}
        {typeof error === 'string' && <p>{error}</p>}
      </div>}
    </details>
  );
}
