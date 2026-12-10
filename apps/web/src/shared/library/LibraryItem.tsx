import { ActionIcon } from '@mantine/core';
import { ChevronRight, Star } from 'lucide-react';
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n/i18n';
import classes from './Library.module.css';

export function LibraryAvatar({ src, placeholder, lazy, className }: {
  src?: string;
  placeholder: ReactNode;
  lazy?: boolean;
  className?: string;
}) {
  const [failed, setFailed] = useState<string>();
  return <span className={className ? `${classes['library-avatar']} ${className}` : classes['library-avatar']} aria-hidden="true">
    {src && src !== failed ? <img src={src} alt="" loading={lazy ? 'lazy' : undefined} decoding="async"
      onError={() => setFailed(src)} /> : placeholder}
  </span>;
}

function LibraryTags({ tags, title }: { tags: string[]; title: string }) {
  const { t, number } = useI18n();
  const id = useId();
  const list = useRef<HTMLSpanElement>(null);
  const counter = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(tags.length);
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const row = list.current;
    const button = counter.current;
    if (!row || !button || expanded) return;
    const measure = () => {
      const bounds = button.getBoundingClientRect();
      const items = Array.from(row.children);
      const limit = items.findIndex((item) => item.getBoundingClientRect().bottom > bounds.bottom + 0.5);
      if (limit < 0) {
        setVisible(items.length);
        return;
      }
      // Reserve room for the disclosure only when a third line is needed.
      let count = limit;
      while (count > 0) {
        const tag = items[count - 1]!.getBoundingClientRect();
        if (tag.bottom <= bounds.top || tag.right + 4 <= bounds.left || tag.left >= bounds.right + 4) break;
        count--;
      }
      setVisible(count);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    observer.observe(button);
    return () => observer.disconnect();
  }, [tags, expanded]);

  function toggle() {
    setExpanded(!expanded);
    if (expanded) requestAnimationFrame(() => counter.current?.scrollIntoView({ block: 'nearest' }));
  }

  const more = Math.max(0, tags.length - visible);
  return <span className={classes.tags} data-expanded={expanded || undefined} data-only-toggle={!visible && !expanded || undefined}>
    <span id={id} className={classes.tagList} ref={list}>
      {tags.map((tag, index) => <span key={tag} dir="auto" aria-hidden={!expanded && index >= visible || undefined}>{tag}</span>)}
    </span>
    <button ref={counter} type="button" className={classes.tagToggle} aria-controls={id} aria-expanded={expanded}
      aria-label={expanded ? t('library.collapseTagsFor', { title }) : t('library.moreTags', { title, count: number.format(more) })}
      onClick={toggle} data-empty={!more && !expanded || undefined}>
      {expanded ? t('library.collapseTags') : `+${number.format(more)}`}
    </button>
  </span>;
}

export function LibraryItem({ title, excerpt, avatar, metadata, tags, actions, supplement, openLabel, disabled, onOpen }: {
  title: string;
  excerpt: string;
  avatar: ReactNode;
  metadata: ReactNode;
  tags?: string[];
  actions: ReactNode;
  supplement?: ReactNode;
  openLabel?: string;
  disabled?: boolean;
  onOpen: () => void;
}) {
  const detailsId = useId();
  const metadataId = useId();
  const describedBy = excerpt ? `${detailsId} ${metadataId}` : metadataId;
  return <li>
    <div className={classes['library-item']}>
      {avatar}
      <span className={classes['library-item-copy']}>
        <strong dir="auto">
          <button type="button" className={classes.openItem} disabled={disabled} onClick={onOpen}
            aria-label={openLabel} aria-describedby={describedBy}>{title}</button>
        </strong>
        {excerpt && <span className={classes['library-item-excerpt']} id={detailsId} dir="auto">{excerpt}</span>}
        {tags && tags.length > 0 && <LibraryTags tags={tags} title={title} />}
      </span>
      <span className={classes['library-item-meta']} id={metadataId}>{metadata}</span>
      <ChevronRight size={16} aria-hidden="true" />
    </div>
    <div className={classes['library-item-actions']}>{actions}</div>
    {supplement}
  </li>;
}

export function LibraryFavoriteButton({ favorite, label, title, pending, disabled, onClick }: {
  favorite: boolean;
  label: string;
  title: string;
  pending?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return <ActionIcon type="button" className={classes['library-favorite']} variant="subtle" size={44} loading={pending}
    disabled={disabled} aria-pressed={favorite} aria-label={label} title={title} onClick={onClick}>
    <Star size={19} fill={favorite ? 'currentColor' : 'none'} aria-hidden="true" />
  </ActionIcon>;
}
