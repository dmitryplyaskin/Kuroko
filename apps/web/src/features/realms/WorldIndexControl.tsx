import type { StoredWorldIndex, WorldIndexModel } from '@kuroko/contracts/worldSearchSettings';
import { Button, Modal, NativeSelect, Popover, Progress } from '@mantine/core';
import { useUnit } from 'effector-react';
import { CircleCheck, Database, ListRestart, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { realmEditorWorldIndex } from './worldIndexModel';
import classes from './WorldIndexControl.module.css';

export function useWorldIndex(model: typeof realmEditorWorldIndex, realmId?: string, revision?: number) {
  const { state, error, pending, open, close, refresh, act } = useUnit({
    state: model.$state, error: model.$error, pending: model.$pending,
    open: model.opened, close: model.closed, refresh: model.refreshed, act: model.requested,
  });
  const status = state && state.state !== 'disabled' && state.state !== 'empty' ? state : null;
  const job = status?.job;
  const working = job?.status === 'queued' || job?.status === 'indexing';
  const deleting = state?.removal?.status === 'pending';
  const ready = status?.state === 'ready' && !job && !deleting;
  useEffect(() => {
    if (!realmId) return;
    open(realmId);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      close();
    };
  }, [realmId, revision, open, close, refresh]);
  useEffect(() => {
    if (!working && !deleting) return;
    const timer = window.setInterval(refresh, 1200);
    return () => window.clearInterval(timer);
  }, [working, deleting, refresh]);
  return { state, status, job, working, deleting, ready, error, pending, refresh, act };
}

type IndexControls = ReturnType<typeof useWorldIndex>;

export function WorldIndexControl({ realmId, revision, dirty, busy }: { realmId: string; revision: number; dirty: boolean; busy: boolean }) {
  const { t } = useI18n();
  const controls = useWorldIndex(realmEditorWorldIndex, realmId, revision);
  const Icon = controls.working || controls.deleting ? ListRestart : controls.ready ? CircleCheck : Database;
  const [opened, setOpened] = useState(false);
  const [deleteProfile, setDeleteProfile] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <Popover opened={opened} onChange={setOpened} position="bottom-end" shadow="sm" width={324} trapFocus returnFocus={deleteProfile === null}
      middlewares={{ flip: true, shift: { padding: 12 } }} onOpen={controls.refresh}>
      <Popover.Target>
        <Button ref={trigger} type="button" variant="default" disabled={busy} onClick={() => setOpened(!opened)}
          leftSection={<Icon size={16} aria-hidden="true" />}>{t('worldIndex.title')}</Button>
      </Popover.Target>
      <Popover.Dropdown className={classes.dropdown}>
        <WorldIndexDetails controls={controls} dirty={dirty} onDelete={(profile) => { setDeleteProfile(profile); setOpened(false); }} />
      </Popover.Dropdown>
    </Popover>
    <WorldIndexDeleteDialog controls={controls} profile={deleteProfile} setProfile={setDeleteProfile} trigger={trigger} />
  </>;
}

export function WorldIndexDetails({ controls, dirty = false, onDelete }: {
  controls: IndexControls; dirty?: boolean; onDelete: (profile: string) => void;
}) {
  const { t, number } = useI18n();
  const { status, job, state, working, deleting, ready, error, pending, refresh, act } = controls;

  const label = deleting ? t('worldIndex.deleting') : status ? t(job ? `worldIndex.${job.status}` : `worldIndex.${status.state}`) : t('worldIndex.title');
  const describe = ({ provider, model }: Pick<WorldIndexModel, 'provider' | 'model'>) =>
    t('worldIndex.model', { provider: t(`embeddings.provider.${provider}`), model });
  const alternatives = status?.available.filter(({ profile }) => profile !== status.model.profile) ?? [];
  const currentBuild = status?.canBuild && status.state !== 'ready' ? status.model : null;
  const build = status?.target && status.target.profile !== currentBuild?.profile &&
    !status.available.some(({ profile }) => profile === status.target?.profile) ? status.target : null;
  const paidBuild = currentBuild?.provider === 'openrouter' || build?.provider === 'openrouter';
  const stored = state?.stored ?? [];
  return <div className={classes.body}>
    <p className={classes.title}>{label}</p>
    {dirty && <p className={classes.note}>{t('worldIndex.saveFirst')}</p>}
    {!status && <>
      {state?.state === 'empty' && <p className={classes.note}>{t('worldIndex.emptyHelp')}</p>}
      {state?.state === 'disabled' && <>
        <p className={classes.note}>{t('worldIndex.disabledHelp')}</p>
        {!dirty && <a href="#settings/embeddings">{t('worldIndex.openSettings')}</a>}
      </>}
      {!state && pending && <output>{t('common.loading')}</output>}
      {!state && error && !pending && <Button type="button" size="compact-sm" variant="default" onClick={refresh}>{t('common.retryLoad')}</Button>}
    </>}
    {status && <>
      <dl className={classes.models}>
        {working && job ? <div>
          <dt>{t('worldIndex.jobModel')}</dt>
          <dd dir="auto">{describe(job.model)}</dd>
        </div> : status.selection === 'world' && <div>
          <dt>{t('worldIndex.worldModel')}</dt>
          <dd dir="auto">{describe(status.model)}</dd>
        </div>}
        <div>
          <dt>{t('worldIndex.defaultModel')}</dt>
          <dd dir="auto">{describe(status.defaultModel)}</dd>
        </div>
      </dl>
      {working && job && <>
        {job.status === 'indexing' && <>
          <Progress value={job.total ? (job.done / job.total) * 100 : 0} aria-label={t('worldIndex.progressLabel')} size="sm" />
          <p className={classes.model} aria-live="polite">{t('worldIndex.progress', { done: number.format(job.done), total: number.format(job.total) })}</p>
        </>}
        <Button type="button" size="compact-sm" variant="default" disabled={pending} onClick={() => act({ action: 'cancel' })}>{t('common.cancel')}</Button>
      </>}
      {!working && !deleting && <>
        {job?.status === 'failed' && <p className={classes.note}>{t('worldIndex.failedHelp')}</p>}
        {status.state === 'different' && <p className={classes.note}>{t('worldIndex.differentHelp')}</p>}
        {!status.target && !currentBuild && !ready && !dirty && <a href="#settings/embeddings">{t('worldIndex.openSettings')}</a>}
        {paidBuild && <p className={classes.note}>{t('worldIndex.openRouterHelp')}</p>}
        {currentBuild && <Button type="button" size="compact-sm" disabled={pending || dirty}
          onClick={() => act({ action: 'build', profile: currentBuild.profile, revision: status.revision })}>
          {t(status.state === 'stale' ? 'worldIndex.rebuild' : 'worldIndex.build')}
        </Button>}
        {build && <Button type="button" size="compact-sm" variant={currentBuild || ready ? 'default' : 'filled'} disabled={pending || dirty}
          onClick={() => act({ action: 'build', profile: build.profile, revision: status.revision })}>
          {build.profile === status.model.profile || !status.model.profile ? t('worldIndex.build') : t('worldIndex.buildWithDefault')}
        </Button>}
        {alternatives.length > 0 && <div className={classes.options}>
          <p className={classes.note}>{t('worldIndex.readyModels')}</p>
          {alternatives.map((model) => <Button key={model.profile} type="button" size="compact-sm" variant="default"
            classNames={{ root: classes.modelOption, label: classes.modelOptionLabel }} disabled={pending}
            onClick={() => act({ action: 'use', profile: model.profile, revision: status.revision })}>
            {describe(model)}
          </Button>)}
        </div>}
        {status.selection === 'world' && <Button type="button" size="compact-sm" variant="subtle" disabled={pending}
          onClick={() => act({ action: 'use-default', revision: status.revision })}>{t('worldIndex.useDefault')}</Button>}
      </>}
    </>}
    {state?.removal?.status === 'failed' && <p className={classes.error} role="alert">{t('worldIndex.deleteFailed')}</p>}
    {stored.length > 0 && !working && !deleting && <Button type="button" size="compact-sm" variant="subtle" color="red"
      aria-haspopup="dialog" leftSection={<Trash2 size={16} aria-hidden="true" />} disabled={pending}
      onClick={() => onDelete(stored.length === 1 ? stored[0]!.profile : '')}>
      {t('worldIndex.delete')}
    </Button>}
    {error && <p className={classes.error} role="alert">{t(`error.${error}`)}</p>}
  </div>;
}

export function WorldIndexDeleteDialog({ controls, profile, setProfile, trigger }: {
  controls: IndexControls; profile: string | null; setProfile: (value: string | null) => void; trigger: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useI18n();
  const { state, working, deleting, pending, act } = controls;
  const stored = state?.stored ?? [];
  const selectedIndex = stored.find((item) => item.profile === profile);
  const describe = ({ model, profile }: StoredWorldIndex) => model ? t('worldIndex.model', {
    provider: t(`embeddings.provider.${model.provider}`), model: model.model,
  }) : t('worldIndex.unknownModel', { id: profile.slice(-6) });
  return <Modal opened={profile !== null} onClose={() => setProfile(null)} title={t('worldIndex.deleteTitle')}
      closeButtonProps={{ 'aria-label': t('common.close') }} returnFocus={false} onExitTransitionEnd={() => trigger.current?.focus()}>
      <div className={classes.deleteDialog}>
        <NativeSelect label={t('worldIndex.deleteModel')} value={profile ?? ''} onChange={(event) => setProfile(event.currentTarget.value)}
          data={[{ value: '', label: t('worldIndex.chooseModel'), disabled: true }, ...stored.map((item) => ({
            value: item.profile, label: t('worldIndex.deleteOption', { model: describe(item), status: t(`worldIndex.stored.${item.status}`) }),
          }))]} />
        {selectedIndex && <p className={classes.model} dir="auto">{describe(selectedIndex)}</p>}
        <p>{t('worldIndex.deleteHelp')}</p>
        <div className={classes.deleteActions}>
          <Button type="button" variant="default" data-autofocus onClick={() => setProfile(null)}>{t('common.cancel')}</Button>
          <Button type="button" color="red" disabled={!state || !selectedIndex || pending || working || deleting} onClick={() => {
            if (!state || !selectedIndex) return;
            act({ action: 'delete', profile: selectedIndex.profile, revision: state.revision });
            setProfile(null);
          }}>{t('common.delete')}</Button>
        </div>
      </div>
    </Modal>;
}
