import { isSceneTrackingMode, sceneWorkerBeforeWaitSeconds, sceneWorkerInstructionLimit } from '@kuroko/contracts/workers';
import { Alert, Button, Checkbox, NativeSelect, Switch, Textarea } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useEffect, useId } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import {
  $sceneInstruction, $sceneInstructionDirty, $sceneInstructionSaved, $sceneTrackingMode, $sceneTrackingValid, $workersBusy, $workersError, $workersState,
  sceneInstructionDiscarded, sceneInstructionEdited, sceneInstructionSaveRequested, sceneTrackingModeEdited,
  sceneWorkerChanged, sceneWorkerRetryRequested, workersOpened, workersPollRequested,
} from './model';
import { SceneWorkerResults } from './SceneWorkerResults';
import classes from './Workers.module.css';

const triggers = ['beforeReply', 'afterReply', 'regenerate', 'variantChanged', 'historyEdited'] as const;

export default function Workers() {
  const { t } = useI18n();
  return <>
    <header className="page-heading">
      <h1 tabIndex={-1}>{t('workers.label')}</h1>
      <p>{t('workers.description')}</p>
    </header>
    <SceneWorkerPanel />
  </>;
}

function SceneWorkerPanel() {
  const { t, number, date } = useI18n();
  const { state, error, busy, open, poll, change, retry } = useUnit({
    state: $workersState, error: $workersError, busy: $workersBusy, open: workersOpened, poll: workersPollRequested,
    change: sceneWorkerChanged, retry: sceneWorkerRetryRequested,
  });
  const title = useId();
  const activity = useId();
  useEffect(() => {
    open();
    const timer = window.setInterval(() => { if (!document.hidden) poll(); }, 3000);
    return () => window.clearInterval(timer);
  }, [open, poll]);

  if (!state) return error ? <div className={classes.feedback}>
    <p role="alert">{t(`error.${error}`)}</p><Button variant="default" onClick={() => open()}>{t('common.retryLoad')}</Button>
  </div> : <output>{t('workers.loading')}</output>;

  const { scene } = state;
  const active = state.presets.find(({ id }) => id === state.activePresetId);
  const needsPreset = !scene.presetId && !active;
  const presetOptions = [
    { value: '', label: active ? t('workers.activePresetNamed', { name: active.name }) : t('workers.activePreset') },
    ...state.presets.map(({ id, name, model }) => ({ value: id, label: `${name} · ${model}` })),
  ];

  return <article className={classes.worker} aria-labelledby={title}>
    <div className={classes.settings}>
      <header className={classes.heading}>
        <div>
          <h2 id={title}>{t('workers.scene')}</h2>
          <p>{t('workers.sceneDescription')}</p>
        </div>
        <Switch checked={scene.enabled} disabled={Boolean(busy)} label={t('workers.enableScene')}
          onChange={({ currentTarget }) => change({ enabled: currentTarget.checked })} />
      </header>
      <SceneWorkerResults results={state.recentSceneResults ?? []} />
      <div className={classes.preset}>
        <NativeSelect label={t('workers.modelPreset')} value={scene.presetId ?? ''} data={presetOptions}
          description={t('workers.modelPresetHelp')} disabled={Boolean(busy)}
          onChange={({ currentTarget }) => change({ presetId: currentTarget.value || null })} />
        {needsPreset && <p>{t('workers.missingPreset')} <a href="#settings/connection">{t('workers.openConnection')}</a></p>}
      </div>
      <fieldset className={classes.triggers}>
        <legend>{t('workers.triggers')}</legend>
        <div className={classes.triggerOptions}>
          {triggers.map((trigger) => <Checkbox key={trigger} color="var(--kr-accent)" label={t(`workers.trigger.${trigger}`)}
            description={t(`workers.triggerHelp.${trigger}`, { seconds: sceneWorkerBeforeWaitSeconds })}
            checked={scene.triggers[trigger]} disabled={Boolean(busy)}
            onChange={({ currentTarget }) => change({ triggers: { [trigger]: currentTarget.checked } })} />)}
        </div>
      </fieldset>
      <SceneInstructionEditor />
      {error && <Alert color="red" role="alert">{t(`error.${error}`)}</Alert>}
    </div>
    <section className={classes.activity} aria-labelledby={activity}>
      <h3 id={activity}>{t('workers.activity')}</h3>
      <dl className={classes.status}>
        <div><dt>{t('workers.queued')}</dt><dd>{number.format(scene.queued)}</dd></div>
        <div><dt>{t('workers.running')}</dt><dd>{number.format(scene.running)}</dd></div>
        <div><dt>{t('workers.failed')}</dt><dd>{number.format(scene.failed)}</dd></div>
        <div><dt>{t('workers.lastSnapshot')}</dt><dd>{scene.lastCompletedAt === null ? t('workers.noSnapshot') : date.format(scene.lastCompletedAt)}</dd></div>
      </dl>
      {scene.lastError && <div className={classes.failure}>
        <p>{t(`error.${scene.lastError}`)}</p>
        <Button variant="default" loading={busy === 'retry'} disabled={!scene.enabled || Boolean(busy)}
          onClick={() => retry()}>{t('workers.retryJobs')}</Button>
      </div>}
    </section>
  </article>;
}

function SceneInstructionEditor() {
  const { t } = useI18n();
  const { instruction, mode, valid, dirty, saved, busy, edit, chooseMode, discard, save } = useUnit({
    instruction: $sceneInstruction, dirty: $sceneInstructionDirty, saved: $sceneInstructionSaved, busy: $workersBusy,
    mode: $sceneTrackingMode, valid: $sceneTrackingValid, edit: sceneInstructionEdited, chooseMode: sceneTrackingModeEdited,
    discard: sceneInstructionDiscarded, save: sceneInstructionSaveRequested,
  });

  return <form className={classes.instruction} onSubmit={(event) => { event.preventDefault(); save(); }}>
    <NativeSelect className={classes.preset} label={t('workers.trackingMode')} value={mode} disabled={Boolean(busy)}
      description={t(`workers.trackingHelp.${mode}`)}
      data={[{ value: 'standard', label: t('workers.trackingMode.standard') }, { value: 'custom', label: t('workers.trackingMode.custom') }]}
      onChange={({ currentTarget }) => { if (isSceneTrackingMode(currentTarget.value)) chooseMode(currentTarget.value); }} />
    {mode === 'custom' && <Textarea label={t('workers.instruction')} description={t('workers.instructionHelp')} placeholder={t('workers.instructionExample')}
      value={instruction} minRows={4} maxRows={12} autosize maxLength={sceneWorkerInstructionLimit} required readOnly={busy === 'instruction'}
      onChange={({ currentTarget }) => edit(currentTarget.value)} />}
    <div className={classes.instructionActions}>
      <Button type="submit" disabled={!valid || !dirty || Boolean(busy)} loading={busy === 'instruction'}>{t('workers.saveInstruction')}</Button>
      {dirty && <Button type="button" variant="default" disabled={Boolean(busy)} onClick={() => discard()}>{t('common.cancel')}</Button>}
      <output>{saved && t('workers.instructionSaved')}</output>
    </div>
  </form>;
}
