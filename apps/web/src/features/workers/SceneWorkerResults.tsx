import type { SceneWorkerResult } from '@kuroko/contracts/workers';
import { Button } from '@mantine/core';
import { useUnit } from 'effector-react';
import { ChevronDown } from 'lucide-react';
import { useId } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { $chatId, $chatLocked, chatOpenRequested } from '../chat/model';
import { SceneSnapshotFields } from './SceneSnapshotFields';
import classes from './Workers.module.css';

export function SceneWorkerResults({ results }: { results: SceneWorkerResult[] }) {
  const { t, date } = useI18n();
  const title = useId();
  const [openChat, chatId, chatLocked] = useUnit([chatOpenRequested, $chatId, $chatLocked]);
  return <section className={`${classes.surface} ${classes.results}`} aria-labelledby={title}>
    <h2 id={title}>{t('workers.recentResults')}</h2>
    {results.length ? results.map((result, index) => <details key={result.chatId} className={classes.result} open={index === 0}>
      <summary>
        <ChevronDown size={16} aria-hidden="true" />
        <bdi>{result.chatTitle}</bdi>
        <time dateTime={new Date(result.createdAt).toISOString()}>{date.format(result.createdAt)}</time>
      </summary>
      <div className={classes.resultBody}>
        <SceneSnapshotFields state={result.state} />
        <Button variant="default" size="compact-sm" disabled={chatLocked && chatId !== result.chatId} onClick={() => {
          openChat(result.chatId);
          window.location.assign('#chat');
        }}>{t('home.openChat')}</Button>
      </div>
    </details>) : <p>{t('workers.resultsEmpty')}</p>}
  </section>;
}
