import type { StoredWorldIndex, WorldIndexModel } from '@kuroko/contracts/worldSearchSettings';
import { Button, Modal, NativeSelect, Popover, Progress, UnstyledButton } from '@mantine/core';
import { useUnit } from 'effector-react';
import { CircleCheck, Database, ListRestart, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import { chatWorldIndex, realmEditorWorldIndex } from './worldIndexModel';
import classes from './WorldIndexControl.module.css';

type Props = { realmId: string; surface: 'chat' } |
  { realmId: string; surface: 'editor'; revision: number; dirty: boolean; busy: boolean };

export function WorldIndexControl(props: Props) {
  const { t, number } = useI18n();
  const { realmId } = props;
  const editor = props.surface === 'editor';
  const revision = editor ? props.revision : undefined;
  const dirty = editor && props.dirty;
  const [opened, setOpened] = useState(false);
  const [deleteProfile, setDeleteProfile] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const model = editor ? realmEditorWorldIndex : chatWorldIndex;
  const { state, error, pending, open, close, refresh, act } = useUnit({
    state: model.$state, error: model.$error, pending: model.$pending,
    open: model.opened, close: model.closed, refresh: model.refreshed, act: model.requested,
  });
  const status = state && state.state !== 'disabled' && state.state !== 'empty' ? state : null;
  const job = status?.job;
  const working = job?.status === 'queued' || job?.status === 'indexing';
  const deleting = state?.removal?.status === 'pending';
  useEffect(() => {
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
  if (!status && !editor) return null;

  const label = deleting ? t('worldIndex.deleting') : status ? t(job ? `worldIndex.${job.status}` : `worldIndex.${status.state}`) : t('worldIndex.title');
  const ready = status?.state === 'ready' && !job && !deleting;
  const Icon = working || deleting ? ListRestart : ready ? CircleCheck : Database;
  const describe = ({ provider, model }: Pick<WorldIndexModel, 'provider' | 'model'>) =>
    t('worldIndex.model', { provider: t(`embeddings.provider.${provider}`), model });
  const alternatives = status?.available.filter(({ profile }) => profile !== status.model.profile) ?? [];
  const currentBuild = status?.canBuild && status.state !== 'ready' ? status.model : null;
  const build = status?.target && status.target.profile !== currentBuild?.profile &&
    !status.available.some(({ profile }) => profile === status.target?.profile) ? status.target : null;
  const paidBuild = currentBuild?.provider === 'openrouter' || build?.provider === 'openrouter';
  const stored = state?.stored ?? [];
  const selectedIndex = stored.find(({ profile }) => profile === deleteProfile);
  const describeStored = ({ model, profile }: StoredWorldIndex) => model ? describe(model) : t('worldIndex.unknownModel', { id: profile.slice(-6) });
  const toggle = () => setOpened((value) => !value);

  return <><Popover opened={opened} onChange={setOpened} position="bottom-end" shadow="sm" width={324} trapFocus returnFocus={deleteProfile === null}
    middlewares={{ flip: true, shift: { padding: 12 } }} onOpen={refresh}>
    <Popover.Target>
      {editor ? <Button ref={trigger} type="button" variant="default" disabled={props.busy} onClick={toggle}
        leftSection={<Icon size={16} aria-hidden="true" />}>{t('worldIndex.title')}</Button>
        : <UnstyledButton ref={trigger} type="button" className={classes.trigger} data-ready={ready || undefined}
          aria-label={label} title={label} onClick={toggle}>
          <Icon size={17} strokeWidth={1.75} aria-hidden="true" />
          <span className={classes.label} aria-live="polite">{label}</span>
        </UnstyledButton>}
    </Popover.Target>
    <Popover.Dropdown className={classes.dropdown}>
      <div className={classes.body}>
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
          onClick={() => { setDeleteProfile(stored.length === 1 ? stored[0]!.profile : ''); setOpened(false); }}>
          {t('worldIndex.delete')}
        </Button>}
        {error && <p className={classes.error} role="alert">{t(`error.${error}`)}</p>}
      </div>
    </Popover.Dropdown>
  </Popover>
    <Modal opened={deleteProfile !== null} onClose={() => setDeleteProfile(null)} title={t('worldIndex.deleteTitle')}
      closeButtonProps={{ 'aria-label': t('common.close') }} returnFocus={false} onExitTransitionEnd={() => trigger.current?.focus()}>
      <div className={classes.deleteDialog}>
        <NativeSelect label={t('worldIndex.deleteModel')} value={deleteProfile ?? ''} onChange={(event) => setDeleteProfile(event.currentTarget.value)}
          data={[{ value: '', label: t('worldIndex.chooseModel'), disabled: true }, ...stored.map((item) => ({
            value: item.profile, label: t('worldIndex.deleteOption', { model: describeStored(item), status: t(`worldIndex.stored.${item.status}`) }),
          }))]} />
        {selectedIndex && <p className={classes.model} dir="auto">{describeStored(selectedIndex)}</p>}
        <p>{t('worldIndex.deleteHelp')}</p>
        <div className={classes.deleteActions}>
          <Button type="button" variant="default" data-autofocus onClick={() => setDeleteProfile(null)}>{t('common.cancel')}</Button>
          <Button type="button" color="red" disabled={!state || !selectedIndex || pending || working || deleting} onClick={() => {
            if (!state || !selectedIndex) return;
            act({ action: 'delete', profile: selectedIndex.profile, revision: state.revision });
            setDeleteProfile(null);
          }}>{t('common.delete')}</Button>
        </div>
      </div>
    </Modal>
  </>;
}
