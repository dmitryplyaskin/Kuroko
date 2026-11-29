import { X } from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import type { Message } from './message';
import classes from './Chat.module.css';

type Role = Message['role'];
export type ChatPortrait = { author: string; src: string };
type Portraits = Partial<Record<Role, ChatPortrait>>;
const emptyPortraits: Portraits = {};
const minimumSideSpace = 300;

export function useChatPortraits(chatId: string, focusHistory: () => void) {
  const side = useRef<HTMLDivElement>(null);
  const triggers = useRef<Partial<Record<Role, HTMLButtonElement>>>({});
  const [hasRoom, setHasRoom] = useState(false);
  const [selection, setSelection] = useState<{ chatId: string; portraits: Portraits }>();

  useLayoutEffect(() => {
    const element = side.current;
    if (!element) return;
    const measure = () => setHasRoom(element.getBoundingClientRect().width >= minimumSideSpace);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const toggle = useCallback((role: Role, portrait: ChatPortrait, trigger: HTMLButtonElement) => {
    triggers.current[role] = trigger;
    setSelection((previous) => {
      const portraits = previous?.chatId === chatId ? previous.portraits : emptyPortraits;
      const active = portraits[role];
      const next = active?.src === portrait.src && active.author === portrait.author ? undefined : portrait;
      return { chatId, portraits: { ...portraits, [role]: next } };
    });
  }, [chatId]);

  const close = useCallback((role: Role) => {
    const trigger = triggers.current[role];
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    else focusHistory();
    setSelection((previous) => previous?.chatId === chatId
      ? { chatId, portraits: { ...previous.portraits, [role]: undefined } } : previous);
  }, [chatId, focusHistory]);

  const portraits = hasRoom && selection?.chatId === chatId ? selection.portraits : emptyPortraits;
  return { side, portraits, toggle: hasRoom ? toggle : undefined, close };
}

export function ChatPortraits({ side, portraits, onClose }: { side: Ref<HTMLDivElement>; portraits: Portraits; onClose: (role: Role) => void }) {
  return <div className={classes['chat-portrait-layout']}>
    {(['assistant', 'user'] as const).map((role) => {
      const portrait = portraits[role];
      return <div key={role} ref={role === 'assistant' ? side : undefined} className={classes['chat-portrait-side']} data-side={role}>
        {portrait && <Portrait key={portrait.src} portrait={portrait} role={role} onClose={() => onClose(role)} />}
      </div>;
    })}
  </div>;
}

function Portrait({ portrait, role, onClose }: { portrait: ChatPortrait; role: Role; onClose: () => void }) {
  const { t } = useI18n();
  const caption = useId();
  const [ratio, setRatio] = useState<number>();
  const [failed, setFailed] = useState(false);
  return <figure data-chat-portrait={role} className={classes['chat-portrait']} aria-labelledby={caption}
    style={{ '--chat-portrait-ratio': ratio } as CSSProperties}>
    {failed ? <p role="alert">{t('realms.avatarPreviewError')}</p> : <img src={portrait.src} alt="" decoding="async"
      onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => setRatio(naturalWidth / naturalHeight)}
      onError={() => setFailed(true)} />}
    <figcaption>
      <bdi id={caption}>{portrait.author}</bdi>
      <button type="button" className="icon-button" aria-label={t('chat.closePortrait', { name: portrait.author })}
        onClick={onClose} onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
        }}><X size={16} aria-hidden="true" /></button>
    </figcaption>
  </figure>;
}
