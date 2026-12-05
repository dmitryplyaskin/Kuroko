import { readAgentInputValues, type AgentInputDefinition } from '@kuroko/contracts/agentInputs';
import { instructionPresetTextLimit, readInstructionText, type InstructionPreviewWorld } from '@kuroko/contracts/instructions';
import { Alert, Button, Checkbox, Modal, NativeSelect, Textarea, TextInput } from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { realmPageSize, realmSearchMaxLength } from '@kuroko/contracts/realms';
import { useEffect, useId, useMemo, useState } from 'react';
import { useUnit } from 'effector-react';
import { useI18n } from '../i18n/i18n';
import { TextTokenCount } from '../token-counts/TextTokenCount';
import { worldContextTemplate } from './guideExamples';
import { templatePreview, templatePreviewWorld, templateWorlds } from './templateQueries';
import classes from './PromptTemplateControls.module.css';

export type ChosenWorld = { id: string; title: string };

export function PromptTemplateControls({ text, disabled, agentName, agentInputs, worldId, worldTitle, fixedWorld = false, onUpdate }: {
  text: string;
  disabled: boolean;
  agentName?: string;
  agentInputs?: AgentInputDefinition[];
  worldId?: string | null;
  worldTitle?: string;
  fixedWorld?: boolean;
  onUpdate: (change: { world?: ChosenWorld | null; code?: string }) => boolean;
}) {
  const { t } = useI18n();
  const [dialog, setDialog] = useState<'preview' | 'world' | null>(null);
  const [insertionError, setInsertionError] = useState<string | null>(null);
  const title = dialog === 'preview' ? 'templates.preview' : 'templates.chooseWorld';
  return <>
    <div className={classes['prompt-template-controls']}>
      {!fixedWorld && <Button type="button" variant="default" size="xs" disabled={disabled} aria-haspopup="dialog" onClick={() => setDialog('world')}>
        {worldTitle ? t('templates.selectedWorld', { title: worldTitle }) : t('templates.insertWorld')}
      </Button>}
      {(worldId || fixedWorld) && <Button type="button" variant="default" size="xs" disabled={disabled}
        onClick={() => setInsertionError(onUpdate({ code: worldContextTemplate }) ? null : text)}>
        {t('templates.insertContext')}
      </Button>}
      <Button type="button" variant="default" size="xs" disabled={disabled || !readInstructionText(text, instructionPresetTextLimit) || (fixedWorld && !worldId)}
        aria-haspopup="dialog" onClick={() => setDialog('preview')}>
        {t('templates.preview')}
      </Button>
      {fixedWorld && !worldId && <span className={classes['prompt-template-hint']}>{t('templates.saveWorldForPreview')}</span>}
    </div>
    {insertionError === text && <Alert color="red" role="alert">{t('templates.insertionLimit')}</Alert>}
    <Modal opened={dialog !== null} onClose={() => setDialog(null)} title={t(title)} size="lg"
      closeButtonProps={{ 'aria-label': t('common.close') }}>
      {dialog === 'preview' && <Preview text={text} agentName={agentName} agentInputs={agentInputs} worldId={worldId} />}
      {dialog === 'world' && <WorldPicker selected={worldId} onSelect={(world) => {
        const code = world && !worldId && !agentInputs?.length && !/\bworld\s*\(/.test(text) ? worldContextTemplate : undefined;
        if (!onUpdate({ world, code })) return false;
        setInsertionError(null);
        setDialog(null);
        return true;
      }} />}
    </Modal>
  </>;
}

function Preview({ text, agentName, agentInputs, worldId }: { text: string; agentName?: string; agentInputs?: AgentInputDefinition[]; worldId?: string | null }) {
  const { t } = useI18n();
  const dialog = useId();
  const [state, load, close, retry] = useUnit([templatePreviewWorld.$state, templatePreviewWorld.requested,
    templatePreviewWorld.closed, templatePreviewWorld.retried]);
  const current = state?.request.dialog === dialog && state.request.input === worldId ? state : null;
  useEffect(() => { if (worldId) load({ dialog, input: worldId }); }, [dialog, load, worldId]);
  useEffect(() => () => { close(dialog); }, [dialog, close]);

  if (!worldId) return <PreviewOutput text={text} agentName={agentName} agentInputs={agentInputs} />;
  if (!current || current.status === 'loading') return <output>{t('realms.loading')}</output>;
  if (current.status === 'error') return <div className={classes['prompt-template-help']}>
    <Alert color="red" role="alert">{t(`error.${current.code}`)}</Alert>
    <Button variant="default" onClick={() => retry(dialog)}>{t('common.retryLoad')}</Button>
  </div>;
  return <PreviewOutput text={text} agentName={agentName} agentInputs={agentInputs} worldId={worldId} world={current.data} />;
}

function PreviewOutput({ text, agentName, agentInputs, worldId, world }: {
  text: string; agentName?: string; agentInputs?: AgentInputDefinition[]; worldId?: string; world?: InstructionPreviewWorld;
}) {
  const { t } = useI18n();
  const dialog = useId();
  const [state, load, close, retry] = useUnit([templatePreview.$state, templatePreview.requested, templatePreview.closed, templatePreview.retried]);
  const [gmMode, setGmMode] = useState(false);
  const [startId, setStartId] = useState(world?.starts[0]?.id ?? '');
  const [valuesText, setValuesText] = useState('{}');
  const [debouncedValues] = useDebouncedValue(valuesText, 300);
  const chatTitle = t('templates.exampleScene');
  const shownAgentName = agentName === undefined ? undefined : agentName || t('templates.exampleAgent');
  const input = useMemo(() => {
    const request = { text, chatTitle, gmMode, agentName: shownAgentName, worldId, startId: startId || undefined };
    if (!agentInputs?.length) return request;
    try {
      const values = readAgentInputValues(JSON.parse(debouncedValues));
      if (values) return { ...request, agentInputs: { definitions: agentInputs, values } };
    } catch { /* Wait for valid input before making a preview request. */ }
  }, [text, chatTitle, gmMode, shownAgentName, worldId, startId, agentInputs, debouncedValues]);
  const current = state?.request.dialog === dialog && state.request.input === input ? state : null;

  useEffect(() => { if (input) load({ dialog, input }); else close(dialog); }, [dialog, load, close, input]);
  useEffect(() => () => { close(dialog); }, [dialog, close]);

  return <div className={classes['prompt-template-help']}>
    <p>{t(shownAgentName === undefined ? 'templates.previewHelp' : 'templates.agentPreviewHelp')}</p>
    {world && <>
      <p>{t('templates.selectedWorld', { title: world.title })}</p>
      {world.starts.length ? <NativeSelect label={t('templates.previewStart')} value={startId}
        data={[{ value: '', label: t('templates.previewWithoutStart') }, ...world.starts.map(({ id, title }) => ({ value: id, label: title }))]}
        onChange={(event) => setStartId(event.currentTarget.value)} />
        : <p className={classes['prompt-template-hint']}>{t('templates.previewNoStarts')}</p>}
    </>}
    {shownAgentName === undefined && <Checkbox label={t('templates.previewGm')} checked={gmMode}
      onChange={(event) => setGmMode(event.currentTarget.checked)} />}
    {agentInputs?.length ? <Textarea label={t('templates.agentPreviewInputs')} description={t('templates.agentPreviewInputsHelp')}
      value={valuesText} onChange={(event) => setValuesText(event.currentTarget.value)} error={!input && t('templates.agentPreviewInputsInvalid')}
      autosize minRows={2} maxRows={8} spellCheck={false} dir="ltr" /> : null}
    {!input ? null : !current || current.status === 'loading' ? <output>{t('templates.loading')}</output> : current.status === 'error'
      ? <>
        <Alert color="red" role="alert" title={current.code === 'prompt_template_invalid' ? t('templates.previewErrorTitle') : undefined}>
          {current.code === 'prompt_template_invalid' && current.field
            ? t('templates.lineError', { line: current.field }) : current.code === 'agent_input_invalid' && current.field
              ? t('templates.agentPreviewInputError', { field: current.field }) : t(`error.${current.code}`)}
        </Alert>
        {current.code !== 'prompt_template_invalid' && current.code !== 'agent_input_invalid' &&
          <Button variant="default" onClick={() => retry(dialog)}>{t('common.retryLoad')}</Button>}
      </>
      : current.data.text ? <>
        <TextTokenCount text={current.data.text} target={agentName !== undefined ? 'subagent' : undefined} />
        <pre dir="auto">{current.data.text}</pre>
      </> : <p>{t('templates.empty')}</p>}
  </div>;
}

export function insertPromptCode(input: HTMLTextAreaElement | null, text: string, code: string, limit: number) {
  const before = text.slice(0, input?.selectionStart ?? text.length);
  const after = text.slice(input?.selectionEnd ?? text.length);
  const next = `${before}${before && !before.endsWith('\n') ? '\n' : ''}${code}${after && !after.startsWith('\n') ? '\n' : ''}${after}`;
  if (next.length <= limit) return next;
}

function WorldPicker({ selected, onSelect }: { selected?: string | null; onSelect: (world: ChosenWorld | null) => boolean }) {
  const { t } = useI18n();
  const dialog = useId();
  const [state, load, close, retry] = useUnit([templateWorlds.$state, templateWorlds.requested, templateWorlds.closed, templateWorlds.retried]);
  const [search, setSearch] = useState('');
  const [query] = useDebouncedValue(search, 200);
  const [offset, setOffset] = useState(0);
  const [full, setFull] = useState(false);
  const current = state?.request.dialog === dialog && state.request.input.q === search && state.request.input.offset === offset ? state : null;

  useEffect(() => {
    if (query === search) load({ dialog, input: { q: query, offset } });
    else close(dialog);
  }, [close, dialog, load, offset, query, search]);
  useEffect(() => () => { close(dialog); }, [dialog, close]);

  return <div className={classes['prompt-template-help']}>
    {full && <Alert color="red" role="alert">{t('templates.insertionLimit')}</Alert>}
    <TextInput label={t('realms.search')} maxLength={realmSearchMaxLength} value={search} data-autofocus
      onChange={(event) => { setSearch(event.currentTarget.value); setOffset(0); }} />
    {!current || current.status === 'loading' ? <output>{t('realms.loading')}</output> : current.status === 'error'
      ? <>
        <Alert color="red" role="alert">{t(`error.${current.code}`)}</Alert>
        <Button variant="default" onClick={() => retry(dialog)}>{t('common.retryLoad')}</Button>
      </>
      : <>
        {current.data.items.length ? <ul className={classes['prompt-world-list']}>
          {current.data.items.map(({ id, title }) => <li key={id}><Button type="button" variant={id === selected ? 'light' : 'default'} fullWidth
            aria-pressed={id === selected} onClick={() => setFull(!onSelect({ id, title }))}>{title}</Button></li>)}
        </ul> : <p>{t(search ? 'realms.noResults' : 'realms.empty')}</p>}
        {(offset > 0 || offset + realmPageSize < current.data.total) && <div className={classes['prompt-template-actions']}>
          <Button type="button" variant="default" disabled={!offset} onClick={() => setOffset(offset - realmPageSize)}>{t('library.previous')}</Button>
          <Button type="button" variant="default" disabled={offset + realmPageSize >= current.data.total}
            onClick={() => setOffset(offset + realmPageSize)}>{t('library.next')}</Button>
        </div>}
      </>}
    {selected && <Button type="button" variant="subtle" onClick={() => onSelect(null)}>{t('templates.clearWorld')}</Button>}
  </div>;
}
