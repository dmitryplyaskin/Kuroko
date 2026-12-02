import type { ChatWorkerStatus as WorkerStatus } from '@kuroko/contracts/workers';
import { ActionIcon, Popover, UnstyledButton } from '@mantine/core';
import { useUnit } from 'effector-react';
import { ChevronDown, Workflow, X } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { SceneSnapshotFields } from '../workers/SceneSnapshotFields';
import { chatMemoryOpened } from './chatMemoryModel';
import {
  $chatWorkerStatus, $chatWorkersCheckFailed, chatWorkersDetailsChanged, chatWorkersRefreshRequested, chatWorkersUnwatched, chatWorkersWatched,
} from './chatWorkerStatusModel';
import popover from './ChatStatus.module.css';
import classes from './ChatWorkerStatus.module.css';

export function ChatWorkerStatus({ chatId }: { chatId: string }) {
  const { status, failed, watch, unwatch, refresh, detailsChanged } = useUnit({
    status: $chatWorkerStatus, failed: $chatWorkersCheckFailed, watch: chatWorkersWatched, unwatch: chatWorkersUnwatched,
    refresh: chatWorkersRefreshRequested, detailsChanged: chatWorkersDetailsChanged,
  });
  useEffect(() => {
    watch(chatId);
    const timer = window.setInterval(() => { if (!document.hidden) refresh(); }, 3000);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      window.clearInterval(timer);
      unwatch();
    };
  }, [chatId, refresh, unwatch, watch]);

  if (status?.chatId !== chatId || !status.workers.length) return null;
  return <WorkerPopover chatId={chatId} workers={status.workers} failed={failed} refresh={refresh} detailsChanged={detailsChanged} />;
}

function WorkerPopover({ chatId, workers, failed, refresh, detailsChanged }: {
  chatId: string; workers: WorkerStatus[]; failed: boolean; refresh: () => void; detailsChanged: (details: boolean) => void;
}) {
  const { t, date } = useI18n();
  const openMemory = useUnit(chatMemoryOpened);
  const [opened, setOpened] = useState(false);
  const titleId = useId();
  const severity = workers.some(({ phase }) => phase === 'failed') ? 'error' : 'ok';
  const label = t(severity === 'error' ? 'chatWorkers.failedTitle' : 'chatWorkers.title');
  function changeOpened(next: boolean) {
    setOpened(next);
    detailsChanged(next);
  }

  return <Popover opened={opened} onChange={changeOpened} position="bottom-end" width={360} shadow="sm" trapFocus returnFocus
    middlewares={{
      flip: { padding: 12 }, shift: { padding: 12 },
      size: { padding: 12, apply: ({ availableHeight, elements }) =>
        elements.floating.style.setProperty('--chat-status-available-height', `${Math.max(0, availableHeight)}px`) },
    }}>
    <Popover.Target>
      <ActionIcon type="button" size={40} variant="subtle" className={popover.trigger} data-severity={severity}
        aria-label={label} title={label} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); changeOpened(!opened); }}>
        <Workflow size={18} aria-hidden="true" />
      </ActionIcon>
    </Popover.Target>
    <Popover.Dropdown className={popover.panel} aria-labelledby={titleId}>
      <div className={popover.header} data-severity={severity}>
        <Workflow size={18} aria-hidden="true" />
        <h2 id={titleId} tabIndex={-1} data-autofocus>{t('chatWorkers.title')}</h2>
        <ActionIcon type="button" variant="subtle" size={32} className={popover.close} aria-label={t('common.close')}
          onClick={() => changeOpened(false)}><X size={16} aria-hidden="true" /></ActionIcon>
      </div>
      {failed && <div className={popover.issue}>
        <p role="alert">{t('chatWorkers.loadFailed')}</p>
        <UnstyledButton type="button" className={popover.action} onClick={refresh}>{t('common.retryLoad')}</UnstyledButton>
      </div>}
      {workers.map((worker) => {
        const { id, name, type, phase, error } = worker;
        const snapshot = type === 'scene' ? worker.snapshot : undefined;
        return <div className={classes.worker} key={id}>
          <div className={classes.workerHeading}>
            <h3><bdi>{name}</bdi></h3>
            <output className={classes.phase} data-failed={phase === 'failed' || undefined}>{t(`chatWorkers.phase.${phase}`)}</output>
          </div>
          {error && <p className={classes.error}>{t(`error.${error}`)}</p>}
          {type === 'memory' ? <UnstyledButton type="button" className={popover.action} onClick={() => {
            changeOpened(false);
            openMemory(chatId);
          }}>{t('chatMemory.title')}</UnstyledButton> : snapshot ? <details className={classes.snapshot} open={workers.length === 1}>
            <summary className={classes.snapshotHeading}>
              <ChevronDown size={14} aria-hidden="true" />
              <span>{t('chatWorkers.snapshot')}</span>
              <time dateTime={new Date(snapshot.createdAt).toISOString()}>{date.format(snapshot.createdAt)}</time>
            </summary>
            <div className={classes.snapshotBody}>
              <SceneSnapshotFields state={snapshot.state} compact />
            </div>
          </details> : !failed && <p>{t(snapshot === null ? 'chatWorkers.noSnapshot' : 'common.loading')}</p>}
        </div>;
      })}
      <div className={classes.footer}><a href="#workers">{t('chatWorkers.manage')}</a></div>
    </Popover.Dropdown>
  </Popover>;
}
