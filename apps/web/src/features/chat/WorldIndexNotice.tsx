import type { WorldIndexModel } from '@kuroko/contracts/worldSearchSettings';
import { Button, Popover, Progress, UnstyledButton } from '@mantine/core';
import { useUnit } from 'effector-react';
import { CircleCheck, Database, ListRestart } from 'lucide-react';
import { useEffect } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import {
  $worldIndexError, $worldIndexPending, $worldIndexStatus, worldIndexActionRequested, worldIndexClosed, worldIndexOpened, worldIndexRefreshed,
} from './worldIndexModel';
import classes from './WorldIndexNotice.module.css';

export function WorldIndexNotice({ realmId }: { realmId: string }) {
  const { t, number } = useI18n();
  const { status, error, pending, open, close, refresh, act } = useUnit({
    status: $worldIndexStatus, error: $worldIndexError, pending: $worldIndexPending, open: worldIndexOpened,
    close: worldIndexClosed, refresh: worldIndexRefreshed, act: worldIndexActionRequested,
  });
  const job = status?.job;
  const working = job?.status === 'queued' || job?.status === 'indexing';
  useEffect(() => {
    open(realmId);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      close();
    };
  }, [realmId, open, close, refresh]);
  useEffect(() => {
    if (!working) return;
    const timer = window.setInterval(refresh, 1200);
    return () => window.clearInterval(timer);
  }, [working, refresh]);
  if (!status) return null;

  const label = t(job ? `worldIndex.${job.status}` : `worldIndex.${status.state}`);
  const ready = status.state === 'ready' && !job;
  const Icon = working ? ListRestart : ready ? CircleCheck : Database;
  const describe = ({ provider, model }: WorldIndexModel) => t('worldIndex.model', { provider: t(`embeddings.provider.${provider}`), model });
  const alternatives = status.available.filter(({ profile }) => profile !== status.model.profile);
  const rebuild = status.state === 'stale' ? status.model : null;
  const build = status.target && status.target.profile !== rebuild?.profile &&
    !status.available.some(({ profile }) => profile === status.target?.profile) ? status.target : null;
  const paidBuild = rebuild?.provider === 'openrouter' || build?.provider === 'openrouter';

  return <Popover position="bottom-end" shadow="sm" width={324} trapFocus
    middlewares={{ flip: true, shift: { padding: 12 } }} onOpen={refresh}>
    <Popover.Target>
      <UnstyledButton type="button" className={classes.trigger} data-ready={ready || undefined}
        aria-label={label} title={label}>
        <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
        <span className={classes.label} aria-live="polite">{label}</span>
      </UnstyledButton>
    </Popover.Target>
    <Popover.Dropdown className={classes.dropdown}>
      <div className={classes.body}>
        <p className={classes.title}>{label}</p>
        <p className={classes.model} dir="auto">{describe(job?.model ?? status.model)}</p>
        {working && job && <>
          {job.status === 'indexing' && <>
            <Progress value={job.total ? (job.done / job.total) * 100 : 0} aria-label={t('worldIndex.progressLabel')} size="sm" />
            <p className={classes.model} aria-live="polite">{t('worldIndex.progress', { done: number.format(job.done), total: number.format(job.total) })}</p>
          </>}
          <Button size="compact-sm" variant="default" disabled={pending} onClick={() => act({ action: 'cancel' })}>{t('common.cancel')}</Button>
        </>}
        {!working && <>
          {job?.status === 'failed' && <p className={classes.note}>{t('worldIndex.failedHelp')}</p>}
          {status.state === 'different' && <p className={classes.note}>{t('worldIndex.differentHelp')}</p>}
          {!status.target && !rebuild && !ready && <a href="#settings/embeddings">{t('worldIndex.openSettings')}</a>}
          {paidBuild && <p className={classes.note}>{t('worldIndex.openRouterHelp')}</p>}
          {rebuild && <Button size="compact-sm" disabled={pending}
            onClick={() => act({ action: 'build', profile: rebuild.profile, revision: status.revision })}>{t('worldIndex.rebuild')}</Button>}
          {build && <Button size="compact-sm" variant={rebuild || ready ? 'default' : 'filled'} disabled={pending}
            onClick={() => act({ action: 'build', profile: build.profile, revision: status.revision })}>
            {build.profile === status.model.profile || !status.model.profile ? t('worldIndex.build') : t('worldIndex.buildWith', { model: build.model })}
          </Button>}
          {alternatives.length > 0 && <div className={classes.options}>
            <p className={classes.note}>{t('worldIndex.readyModels')}</p>
            {alternatives.map((model) => <Button key={model.profile} size="compact-sm" variant="default" disabled={pending} title={describe(model)}
              onClick={() => act({ action: 'use', profile: model.profile, revision: status.revision })}>
              {describe(model)}
            </Button>)}
          </div>}
        </>}
        {error && <p className={classes.error} role="alert">{t(`error.${error}`)}</p>}
      </div>
    </Popover.Dropdown>
  </Popover>;
}
