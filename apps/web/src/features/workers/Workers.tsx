import {
  isSceneTrackingMode, memoryWorkerTriggers, readWorkerName, sceneWorkerBeforeWaitSeconds, sceneWorkerInstructionLimit,
  workerNameLimit, workerTypes, type SavedWorker, type SceneWorkerTriggers, type WorkerDraft, type WorkerType, type WorkersState,
} from '@kuroko/contracts/workers';
import { Alert, Button, Checkbox, Modal, NativeSelect, Switch, Tabs, Textarea, TextInput } from '@mantine/core';
import { useUnit } from 'effector-react';
import { Plus, Trash2, Workflow } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { $activeSession } from '../../platform/session/model';
import { DiscardChangesDialog } from '../../shared/dialogs/DiscardChangesDialog';
import type { ErrorCode } from '../../shared/http/api';
import { useI18n } from '../../shared/i18n/i18n';
import { UiSlot } from '../../modules/UiSlot';
import library from '../../shared/library/Library.module.css';
import { LibraryBackButton } from '../../shared/library/LibraryControls';
import {
  $workerEditing, $workerEditorDirty, $workersBusy, $workersError, $workersState, workerActionRequested, workerDraftChanged,
  workerDraftDiscarded, workerEditorClosed, workerEditorOpened,
  workersOpened, workersPollRequested, type WorkerMutation,
} from './model';
import { WorkerRecentResults } from './WorkerRecentResults';
import classes from './Workers.module.css';

const triggerGroups = [
  { name: 'reply', events: ['beforeReply', 'afterReply'] },
  { name: 'regeneration', events: ['beforeRegenerate', 'afterRegenerate'] },
  { name: 'history', events: ['variantChanged', 'historyEdited'] },
] as const;

export default function Workers() {
  const { t, date, number } = useI18n();
  const { state, error, busy, editing, session, open, poll, edit, close, changeDraft, request } = useUnit({
    state: $workersState, error: $workersError, busy: $workersBusy, editing: $workerEditing, session: $activeSession,
    open: workersOpened, poll: workersPollRequested, edit: workerEditorOpened, close: workerEditorClosed,
    changeDraft: workerDraftChanged, request: workerActionRequested,
  });
  const page = useRef<HTMLElement>(null);
  useEffect(() => {
    open();
    const timer = window.setInterval(() => { if (!document.hidden) poll(); }, 3000);
    return () => window.clearInterval(timer);
  }, [open, poll, session]);
  const editorKey = editing ? editing.saved?.id ?? 'new' : null;
  useEffect(() => { page.current?.querySelector('h1')?.focus(); }, [editorKey]);

  return <section ref={page} className={classes.page} aria-labelledby="workers-title">
    {editing && state ? <>
      <WorkerEditor key={editorKey} state={state} initial={editing.saved} draft={editing.draft}
        busy={busy} error={error} close={close} changeDraft={changeDraft} request={request} />
      <UiSlot key={`workers-slot:${editorKey}`} name="workers.panel" className={classes.extension}
        context={{ mode: 'editor', workerId: editing.saved?.id ?? null }} />
    </> : <>
      <header className={`page-heading ${classes.libraryHeading}`}>
        <div>
          <h1 id="workers-title" tabIndex={-1}>{t('workers.label')}</h1>
          <p>{t('workers.description')}</p>
        </div>
        {state && <Button leftSection={<Plus size={16} aria-hidden="true" />} disabled={Boolean(busy)}
          onClick={() => edit(undefined)}>{t('workers.create')}</Button>}
      </header>
      <UiSlot name="workers.panel" className={classes.extension} context={{ mode: 'list', workerId: null }} />
      {error && <div className={classes.feedback}>
        <p role="alert">{t(`error.${error}`)}</p>
        <Button variant="default" onClick={() => open()}>{t('common.retryLoad')}</Button>
      </div>}
      {state ? <div className={library['library-panel']}>
        {state.workers.length ? <ul className={library['library-list']} aria-label={t('workers.label')}>
          {state.workers.map((worker) => <li className={classes.row} key={worker.id}>
            <div className={classes.rowIcon}><Workflow size={20} aria-hidden="true" /></div>
            <div className={classes.rowName}>
              <h2><bdi>{worker.name}</bdi></h2>
              <div className={classes.rowMeta}>
                <span>{t(`workers.type.${worker.type}`)}</span>
                {worker.failed > 0 ? <span className={classes.failed}>{t('workers.failedCount', { count: number.format(worker.failed) })}</span>
                  : worker.running > 0 ? <span>{t('workers.runningCount', { count: number.format(worker.running) })}</span>
                  : worker.queued > 0 ? <span>{t('workers.queuedCount', { count: number.format(worker.queued) })}</span>
                  : worker.enabled && !Object.values(worker.triggers).some(Boolean) ? <span>{t('workers.noEvents')}</span>
                  : worker.lastCompletedAt === null ? <span>{t(worker.type === 'memory' ? 'workers.noReviewsYet' : 'workers.noResultsYet')}</span>
                  : <time dateTime={new Date(worker.lastCompletedAt).toISOString()}>{date.format(worker.lastCompletedAt)}</time>}
              </div>
            </div>
            <div className={classes.rowActions}>
              <Switch label={t(worker.enabled ? 'workers.enabled' : 'workers.disabled')} aria-label={t('workers.enabledNamed', { name: worker.name })}
                checked={worker.enabled} disabled={Boolean(busy)} onChange={({ currentTarget }) =>
                  request({ kind: 'update', id: worker.id, revision: worker.revision, change: { enabled: currentTarget.checked } })} />
              <Button variant="default" aria-label={t('workers.editNamed', { name: worker.name })}
                disabled={Boolean(busy)} onClick={() => edit(worker)}>{t('workers.edit')}</Button>
            </div>
            <UiSlot name="workers.item" className={classes.rowExtension}
              context={{ workerId: worker.id, type: worker.type, enabled: worker.enabled }} />
          </li>)}
        </ul> : <p className={`${library['library-message']} ${classes.empty}`}>{t('workers.empty')}</p>}
      </div> : !error && <output>{t('workers.loading')}</output>}
    </>}
  </section>;
}

function WorkerEditor({ state, initial, draft, busy, error, close, changeDraft, request }: {
  state: WorkersState; initial?: SavedWorker; draft: WorkerDraft; busy: 'create' | 'update' | 'remove' | 'retry' | null; error: ErrorCode | null;
  close: () => void; changeDraft: (change: Partial<WorkerDraft>) => void; request: (action: WorkerMutation) => void;
}) {
  const { t } = useI18n();
  const { dirty, discard } = useUnit({ dirty: $workerEditorDirty, discard: workerDraftDiscarded });
  const [dialog, setDialog] = useState<'leave' | 'discard' | 'delete' | null>(null);
  const [view, setView] = useState<string | null>('settings');
  const formId = useId();
  const overview = useId();
  const worker = state.workers.find(({ id }) => id === initial?.id);
  const active = state.presets.find(({ id }) => id === state.activePresetId);
  const presetOptions = [
    { value: '', label: active ? t('workers.activePresetNamed', { name: active.name }) : t('workers.activePreset') },
    ...state.presets.map(({ id, name, model }) => ({ value: id, label: `${name} · ${model}` })),
  ];
  const name = readWorkerName(draft.name);
  const memory = draft.type === 'memory';
  const memoryExists = !initial && state.workers.some(({ type }) => type === 'memory');
  const valid = name && (memory ? !memoryExists : draft.mode === 'standard' || draft.instruction.trim());
  const stale = initial && worker?.revision !== initial.revision;
  const deleting = busy === 'remove';

  const settings = <>
    {(error || stale) && <Alert className={classes.editorError} color="red" role="alert">
      {t(`error.${error ?? (worker ? 'worker_conflict' : 'worker_not_found')}`)}
    </Alert>}
      <form id={formId} className={classes.settings} onSubmit={(event) => {
        event.preventDefault();
        if (!name || !valid || stale || busy || dialog || (initial && !dirty)) return;
        const { type, automaticContext, ...change } = { ...draft, name };
        const settingsChange = memory ? { ...change, automaticContext, mode: 'standard' as const, instruction: '' } : change;
        if (initial) request({ kind: 'update', id: initial.id, revision: initial.revision, change: settingsChange, closeEditor: true });
        else request({ kind: 'create', draft: { ...settingsChange, type } });
      }}>
        <fieldset className={classes.fields} disabled={Boolean(busy)}>
          <section className={`${classes.surface} ${classes.overview}`} aria-labelledby={overview}>
            <div className={classes.sectionHead}>
              <h2 id={overview}>{t('workers.overview')}</h2>
              <Switch label={t('workers.enableScene')} checked={draft.enabled} onChange={({ currentTarget: { checked } }) =>
                changeDraft({ enabled: checked })} />
            </div>
            <div className={classes.connectionFields}>
              <TextInput label={t('workers.name')} value={draft.name} maxLength={workerNameLimit} required
                onChange={({ currentTarget: { value } }) => changeDraft({ name: value })} />
              <div className={classes.preset}>
                <NativeSelect label={t('workers.modelPreset')} value={draft.presetId ?? ''} data={presetOptions}
                  onChange={({ currentTarget: { value } }) => changeDraft({ presetId: value || null })} />
                {!draft.presetId && !active && <p>{t('workers.missingPreset')} <a href="#settings/connection">{t('workers.openConnection')}</a></p>}
              </div>
            </div>
            {!initial && <NativeSelect className={classes.workerType} label={t('workers.type')} value={draft.type}
              data={workerTypes.map((type) => ({ value: type, label: t(`workers.type.${type}`), disabled: type === 'memory' && memoryExists }))}
              onChange={({ currentTarget: { value } }) => {
                const type = workerTypes.find((type) => type === value);
                if (type) changeDraft({ type });
              }} />}
            {memory && <Switch label={t('workers.automaticContext')} description={t('workers.automaticContextHelp')}
              checked={draft.automaticContext ?? false} onChange={({ currentTarget: { checked } }) => changeDraft({ automaticContext: checked })} />}
          </section>
          {(!memory || !draft.automaticContext) &&
            <WorkerTriggers type={draft.type} enabled={draft.enabled} triggers={draft.triggers} onChange={(triggers) => changeDraft({ triggers })} />}
          {!memory && <WorkerTracking draft={draft} onChange={changeDraft} />}
        </fieldset>
      </form>
  </>;

  return <>
    <div className={classes.editorNav}>
      <LibraryBackButton label={t('workers.back')} disabled={Boolean(busy)} onClick={() => dirty ? setDialog('leave') : close()} />
    </div>
    <header className={`page-heading ${library['library-heading']} ${classes.editorHeading}`}>
      <div className={classes.editorTitle}>
        <h1 id="workers-title" tabIndex={-1}>{initial ? <bdi>{initial.name}</bdi> : t('workers.create')}</h1>
        {initial && <p>{t(`workers.type.${initial.type}`)}</p>}
      </div>
      {view === 'settings' && <div className={classes.headingActions}>
        {initial && <Button type="button" variant="subtle" color="red" disabled={Boolean(stale || busy)}
          leftSection={<Trash2 size={16} aria-hidden="true" />} onClick={() => setDialog('delete')}>{t('common.delete')}</Button>}
        <Button type="button" variant="default" disabled={!dirty || Boolean(busy)} onClick={() => setDialog('discard')}>{t('common.cancel')}</Button>
        <Button type="submit" form={formId} disabled={!valid || Boolean(stale || busy) || Boolean(initial && !dirty)}
          loading={busy === 'create' || busy === 'update'}>{t('common.save')}</Button>
      </div>}
    </header>
    {initial ? <Tabs value={view} onChange={setView} keepMounted={false} className={classes.tabs}>
      <Tabs.List aria-label={t('workers.label')}>
        <Tabs.Tab value="settings" disabled={Boolean(busy)}>{t('workers.settingsTab')}</Tabs.Tab>
        <Tabs.Tab value="results" disabled={Boolean(busy)}>{t('workers.resultsTab')}</Tabs.Tab>
      </Tabs.List>
      <Tabs.Panel value="settings">{settings}</Tabs.Panel>
      <Tabs.Panel value="results">
        {worker ? <WorkerActivity worker={worker} busy={busy} error={error} retry={() => request({ kind: 'retry', id: worker.id })} />
          : <Alert color="red" role="alert">{t('error.worker_not_found')}</Alert>}
      </Tabs.Panel>
    </Tabs> : settings}
    <DiscardChangesDialog opened={dialog === 'leave' || dialog === 'discard'} onClose={() => setDialog(null)} onDiscard={() => {
      if (dialog === 'leave') close();
      else {
        discard();
        setDialog(null);
      }
    }} />
    {initial && <Modal title={t('workers.deleteTitle')} opened={dialog === 'delete'} onClose={() => { if (!deleting) setDialog(null); }}
      closeOnEscape={!deleting} closeOnClickOutside={!deleting} withCloseButton={!deleting}>
      <p className={classes.deleteDescription}>{t(initial.type === 'memory' ? 'workers.deleteMemoryDescription' : 'workers.deleteDescription', { name: initial.name })}</p>
      {error && <Alert color="red" role="alert">{t(`error.${error}`)}</Alert>}
      <div className={classes.actions}>
        <Button variant="default" disabled={deleting} data-autofocus onClick={() => setDialog(null)}>{t('common.cancel')}</Button>
        <Button color="red" loading={deleting} disabled={Boolean(stale)}
          onClick={() => request({ kind: 'remove', id: initial.id, revision: initial.revision })}>{t('common.delete')}</Button>
      </div>
    </Modal>}
  </>;
}

function WorkerTriggers({ type, enabled, triggers, onChange }: {
  type: WorkerType; enabled: boolean; triggers: SceneWorkerTriggers; onChange: (triggers: SceneWorkerTriggers) => void;
}) {
  const { t } = useI18n();
  const title = useId();
  const help = useId();
  const memory = type === 'memory';
  const groups = triggerGroups.map(({ name, events }) => ({ name,
    events: events.filter((event) => !memory || memoryWorkerTriggers.some((trigger) => trigger === event)) }));
  return <section className={memory ? `${classes.surface} ${classes.memoryTriggers}` : classes.surface} aria-labelledby={title} aria-describedby={help}>
    <div className={classes.sectionIntro}>
      <h2 id={title}>{t('workers.triggers')}</h2>
      <p id={help}>{memory ? t('workers.memoryTiming') : t('workers.triggerTiming', { seconds: sceneWorkerBeforeWaitSeconds })}</p>
    </div>
    <div className={classes.triggerGroups}>
      {groups.map(({ name, events }) => <fieldset key={name} className={classes.triggerGroup}>
        <legend>{t(`workers.triggerGroup.${name}`)}</legend>
        {events.map((event) => <Checkbox key={event} color="var(--kr-accent)" label={t(`workers.trigger.${event}`)}
          checked={triggers[event]} onChange={({ currentTarget: { checked } }) => onChange({ ...triggers, [event]: checked })} />)}
      </fieldset>)}
    </div>
    {!memory && <p className={classes.triggerHint}>{t('workers.triggerReuse')}</p>}
    {enabled && !groups.some(({ events }) => events.some((event) => triggers[event])) && <output className={classes.triggerWarning}>{t('workers.noEventsHelp')}</output>}
  </section>;
}

function WorkerTracking({ draft, onChange }: { draft: WorkerDraft; onChange: (change: Partial<WorkerDraft>) => void }) {
  const { t } = useI18n();
  const title = useId();
  return <section className={`${classes.surface} ${classes.tracking}`} aria-labelledby={title}>
    <h2 id={title}>{t('workers.tracking')}</h2>
    <NativeSelect label={t('workers.trackingMode')} value={draft.mode} description={t(`workers.trackingHelp.${draft.mode}`)}
      data={[{ value: 'standard', label: t('workers.trackingMode.standard') }, { value: 'custom', label: t('workers.trackingMode.custom') }]}
      onChange={({ currentTarget: { value } }) => { if (isSceneTrackingMode(value)) onChange({ mode: value }); }} />
    {draft.mode === 'custom' && <Textarea label={t('workers.instruction')} description={t('workers.instructionHelp')}
      placeholder={t('workers.instructionExample')} value={draft.instruction} minRows={6} maxRows={14}
      autosize maxLength={sceneWorkerInstructionLimit} required
      onChange={({ currentTarget: { value } }) => onChange({ instruction: value })} />}
  </section>;
}

function WorkerActivity({ worker, busy, error, retry }: { worker: SavedWorker; busy: string | null; error: ErrorCode | null; retry: () => void }) {
  const { t, date, number } = useI18n();
  const activity = useId();
  return <div className={classes.activity}>
    {error && <Alert color="red" role="alert">{t(`error.${error}`)}</Alert>}
    <section className={classes.surface} aria-labelledby={activity}>
      <h2 id={activity}>{t('workers.activity')}</h2>
      <dl className={classes.status}>
        <div><dt>{t('workers.queued')}</dt><dd>{number.format(worker.queued)}</dd></div>
        <div><dt>{t('workers.running')}</dt><dd>{number.format(worker.running)}</dd></div>
        <div className={worker.failed ? classes.failed : undefined}><dt>{t('workers.failed')}</dt><dd>{number.format(worker.failed)}</dd></div>
        <div><dt>{t(worker.type === 'memory' ? 'workers.lastReview' : 'workers.lastSnapshot')}</dt>
          <dd>{worker.lastCompletedAt === null ? t('workers.noSnapshot') : date.format(worker.lastCompletedAt)}</dd></div>
      </dl>
      {worker.lastError && <div className={classes.failure}>
        <p>{t(`error.${worker.lastError}`)}</p>
        <Button variant="default" loading={busy === 'retry'} disabled={(worker.type === 'scene' && !worker.enabled) || Boolean(busy)}
          onClick={retry}>{t('workers.retryJobs')}</Button>
      </div>}
    </section>
    <WorkerRecentResults worker={worker} />
  </div>;
}
