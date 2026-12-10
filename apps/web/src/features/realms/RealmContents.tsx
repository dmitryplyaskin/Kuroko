import type { Realm } from '@kuroko/contracts/realms';
import { NativeSelect } from '@mantine/core';
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { useI18n } from '../../shared/i18n/i18n';
import classes from './Realms.module.css';

export const realmParts = ['base', 'instructions', 'characters', 'playerRoles', 'lorebook', 'starts', 'variables'] as const;
type StandardPart = typeof realmParts[number];
export type RealmPart = StandardPart | `section:${string}`;

export function sectionPart(id: string): `section:${string}` {
  return `section:${id}`;
}

export function getRealmSection(realm: Realm, part: RealmPart) {
  if (part.startsWith('section:')) return realm.sections?.find((section) => sectionPart(section.id) === part);
}

function isStandardPart(part: RealmPart): part is StandardPart {
  return realmParts.some((name) => name === part);
}

export function RealmContents({ realm, variableCount, part, onPart, onCreateSection, children }: {
  realm: Realm;
  variableCount: number;
  part: RealmPart;
  onPart: (part: RealmPart) => void;
  onCreateSection: () => void;
  children: ReactNode;
}) {
  const { t, number } = useI18n();
  const panel = useId();
  const index = useRef<HTMLElement>(null);
  const untitledSection = t('realms.untitledSection');
  const partTitle = isStandardPart(part) ? t(`realms.part.${part}`) : getRealmSection(realm, part)?.title.trim() || untitledSection;
  const sections = [
    ...realmParts.map((id) => ({
      id, title: t(`realms.part.${id}`),
      count: id === 'base' || id === 'instructions' ? undefined : id === 'variables' ? variableCount : realm[id]?.length ?? 0,
    })),
    ...(realm.sections ?? []).map((section) => ({
      id: sectionPart(section.id), title: section.title.trim() || untitledSection, count: section.entries.length,
    })),
  ];

  useEffect(() => {
    const nav = index.current;
    const active = nav?.querySelector('[aria-current]');
    if (!nav || !active || nav.scrollWidth <= nav.clientWidth) return;
    const frame = nav.getBoundingClientRect();
    const choice = active.getBoundingClientRect();
    nav.scrollLeft += Math.min(0, choice.left - frame.left) || Math.max(0, choice.right - frame.right);
  }, [part]);

  function sectionButton(id: RealmPart, title: string, count?: number) {
    return <button type="button" key={id} className={classes['realms-index-choice']} aria-current={part === id ? 'true' : undefined}
      aria-controls={panel} onClick={() => onPart(id)}>
      <span>{title}</span>
      {count !== undefined && <span className={classes['realms-index-count']}>{number.format(count)}</span>}
    </button>;
  }
  return (
    <div className={classes['realms-workbench']}>
      <div className={classes['realms-index-area']}>
        <NativeSelect className={classes.mobileIndex} aria-label={t('realms.index')} aria-controls={panel} value={part}
          data={sections.map(({ id, title, count }) => ({ value: id, label: count === undefined ? title : `${title} (${number.format(count)})` }))}
          onChange={({ currentTarget }) => {
            const selected = sections.find(({ id }) => id === currentTarget.value);
            if (selected) onPart(selected.id);
          }} />
        <nav className={classes['realms-index']} aria-label={t('realms.index')} ref={index}>
          <div className={classes['realms-index-group']}>
            {sections.slice(0, realmParts.length).map(({ id, title, count }) => sectionButton(id, title, count))}
          </div>
          {Boolean(realm.sections?.length) && <div className={[classes['realms-index-group'], classes['realms-index-custom']].join(' ')}>
            {sections.slice(realmParts.length).map(({ id, title, count }) => sectionButton(id, title, count))}
          </div>}
        </nav>
        <button type="button" className={[classes['realms-index-choice'], classes['realms-create-section']].join(' ')} onClick={onCreateSection}>
          <Plus size={16} aria-hidden="true" /><span>{t('realms.createSection')}</span>
        </button>
      </div>
      <section id={panel} className={classes['realms-paper']} aria-label={partTitle}>
        <h2 className={classes['realms-part-title']}>{partTitle}</h2>
        {children}
      </section>
    </div>
  );
}
