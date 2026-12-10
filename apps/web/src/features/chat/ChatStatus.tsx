import type { ChatWarning } from '@kuroko/contracts/chat';
import { providers } from '@kuroko/contracts/connectionSettings';
import { ActionIcon, NativeSelect, Popover, UnstyledButton } from '@mantine/core';
import { useUnit } from 'effector-react';
import { ChevronDown, CircleAlert, CircleCheck, TriangleAlert, X } from 'lucide-react';
import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { UiSlot } from '../../modules/UiSlot';
import { useI18n } from '../../shared/i18n/i18n';
import { $personaSelection, personaRestorationRequested } from '../personas/selectionModel';
import { WorldIndexDeleteDialog, WorldIndexDetails, useWorldIndex } from '../realms/WorldIndexControl';
import { chatWorldIndex, hasIncompatibleWorldIndex } from '../realms/worldIndexModel';
import { $chatStatus, chatInstructionChanged, chatStatusClosed, chatStatusOpened, chatStatusRefreshed, chatWarningIgnored } from './chatStatusModel';
import classes from './ChatStatus.module.css';

export function ChatStatus({ chatId, realmId, locked }: { chatId: string; realmId?: string; locked: boolean }) {
  const { t } = useI18n();
  const { status, watch, unwatch, refresh, ignore, selection, restore, bindInstruction } = useUnit({
    status: $chatStatus, watch: chatStatusOpened, unwatch: chatStatusClosed, refresh: chatStatusRefreshed,
    ignore: chatWarningIgnored, selection: $personaSelection, restore: personaRestorationRequested,
    bindInstruction: chatInstructionChanged,
  });
  const index = useWorldIndex(chatWorldIndex, realmId);
  const [opened, setOpened] = useState(false);
  const [indexExpanded, setIndexExpanded] = useState<boolean>();
  const [deleteProfile, setDeleteProfile] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const headingId = useId();
  const indexId = useId();

  useEffect(() => {
    watch(chatId);
    window.addEventListener('focus', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      setOpened(false);
      setDeleteProfile(null);
      unwatch();
    };
  }, [chatId, watch, unwatch, refresh]);

  const indexProblem = status.usesWorldSearch && hasIncompatibleWorldIndex(index.state);
  const severity = indexProblem ? 'error' : status.warnings.length || status.connectionIssue ? 'warning' : 'ok';
  const Icon = indexProblem ? CircleAlert : severity === 'warning' ? TriangleAlert : CircleCheck;
  const unchecked = status.unchecked || (status.usesWorldSearch && !index.state);
  const checkFailed = status.failed || (status.usesWorldSearch && !index.state && Boolean(index.error));
  const label = unchecked && severity === 'ok' ? t('chatStatus.title') : t(`chatStatus.${severity}`);
  const withIndex = Boolean(index.status || (realmId && index.error));
  const showIndex = indexExpanded ?? indexProblem;
  const refreshChecks = () => { refresh(); index.refresh(); };

  return <>
    <Popover opened={opened} onChange={setOpened} position="bottom-end" width={360} shadow="sm" trapFocus returnFocus={deleteProfile === null}
      middlewares={{
        flip: { padding: 12 }, shift: { padding: 12 },
        size: { padding: 12, apply: ({ availableHeight, elements }) =>
          elements.floating.style.setProperty('--chat-status-available-height', `${Math.max(0, availableHeight)}px`) },
      }} onOpen={() => { setIndexExpanded(undefined); refreshChecks(); }}>
      <Popover.Target>
        <ActionIcon ref={trigger} type="button" size={40} variant="subtle" className={classes.trigger} data-severity={severity}
          aria-label={label} title={label} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setOpened(!opened); }}>
          <Icon size={18} aria-hidden="true" />
        </ActionIcon>
      </Popover.Target>
      <Popover.Dropdown className={classes.panel} aria-labelledby={headingId}>
        <div className={classes.header} data-severity={severity}>
          <Icon size={18} aria-hidden="true" />
          <h2 id={headingId} ref={heading} tabIndex={-1} data-autofocus>{t('chatStatus.title')}</h2>
          <ActionIcon type="button" variant="subtle" size={32} className={classes.close} aria-label={t('common.close')}
            onClick={() => setOpened(false)}><X size={16} aria-hidden="true" /></ActionIcon>
        </div>
        {checkFailed && <div className={classes.issue}>
          <p>{t('chatStatus.loadFailed')}</p>
          <UnstyledButton type="button" className={classes.action} disabled={status.pending || index.pending}
            onClick={refreshChecks}>{t('common.retryLoad')}</UnstyledButton>
        </div>}
        {!checkFailed && severity === 'ok' && <output className={classes.issue}>{t(unchecked ? 'common.loading' : 'chatStatus.clear')}</output>}
        {status.connectionIssue && <div className={classes.issue}>
          <p>{t(status.connectionIssue === 'missing_key' ? 'chat.setupKey' : 'chat.setupPreset')}</p>
          <a className={classes.action} href="#settings/connection">{t('home.configureConnection')}</a>
        </div>}
        {status.instructions && <div className={classes.issue}>
          <NativeSelect label={t('chatStatus.instructionPreset')} value={status.instructions.chatPresetId ?? ''}
            data={[{ value: '', label: t(realmId ? 'chatStatus.inheritInstruction' : 'chatStatus.defaultInstruction') },
              ...status.instructions.choices.map(({ id, name }) => ({ value: id, label: name }))]}
            disabled={locked || status.pending || status.instructionPending || !status.instructions.choices.length}
            onChange={({ currentTarget }) => bindInstruction(currentTarget.value || null)} />
          {status.instructions.active.length > 0 && <dl className={classes.values}>
            {status.instructions.active.map(({ scope, name }) => <Fragment key={scope}>
              <dt>{t(`instructions.binding.${scope}`)}</dt><dd><bdi>{name}</bdi></dd>
            </Fragment>)}
          </dl>}
          {status.instructionPending && <output>{t('common.loading')}</output>}
          {status.instructionError && <p role="alert">{t(`error.${status.instructionError}`)}</p>}
        </div>}
        {indexProblem && <div className={classes.issue} data-severity="error">
          <h3>{t('chatStatus.indexMismatch')}</h3>
          <p>{t('chatStatus.indexMismatchHelp')}</p>
        </div>}
        {status.warnings.map((warning) => {
          const restoreId = warning.kind === 'persona' && warning.previous?.name ? warning.previous.id : null;
          const title = t(`chatStatus.${warning.kind}`);
          return <div className={classes.issue} key={warning.kind}>
            <div className={classes.issueHeader}>
              <h3>{title}</h3>
              <UnstyledButton type="button" className={classes.action} aria-label={t('chatStatus.ignoreNamed', { issue: title })}
                onClick={() => { heading.current?.focus(); ignore(warning); }}>{t('chatStatus.ignore')}</UnstyledButton>
            </div>
            {warning.kind !== 'instructions' && <WarningComparison warning={warning} />}
            {restoreId && <UnstyledButton type="button" className={classes.restore} disabled={locked || selection.pending}
              onClick={() => { setRestoring(warning.key); heading.current?.focus(); restore(restoreId); }}>
              {t('chatStatus.restorePersona')}
            </UnstyledButton>}
            {warning.kind === 'persona' && restoring === warning.key && selection.error && <p role="alert">{t(`error.${selection.error}`)}</p>}
          </div>;
        })}
        {withIndex && <div className={classes.index}>
          <UnstyledButton type="button" className={classes.indexButton} aria-expanded={showIndex} aria-controls={indexId}
            onClick={() => setIndexExpanded(!showIndex)}>
            {t('worldIndex.title')}
            <ChevronDown size={16} aria-hidden="true" />
          </UnstyledButton>
          <div id={indexId} hidden={!showIndex} className={classes.indexDetails}>
            {showIndex && <WorldIndexDetails controls={index} onDelete={(profile) => { setDeleteProfile(profile); setOpened(false); }} />}
          </div>
        </div>}
        {opened && <UiSlot name="chat.status.details" className={classes.extension}
          context={{ chatId, realmId: realmId ?? null, severity, checking: status.pending || index.pending }} />}
      </Popover.Dropdown>
    </Popover>
    <output className={classes.announcement}>{severity !== 'ok' && label}</output>
    <WorldIndexDeleteDialog controls={index} profile={deleteProfile} setProfile={setDeleteProfile} trigger={trigger} />
  </>;
}

function WarningComparison({ warning }: { warning: Exclude<ChatWarning, { kind: 'instructions' }> }) {
  const { t } = useI18n();
  const sharedProvider = warning.kind === 'model' && warning.previous.provider === warning.current.provider
    ? providers[warning.current.provider].label : undefined;
  return <>
    {sharedProvider && <span className={classes.provider}>{sharedProvider}</span>}
    <dl className={classes.values}>
      {(['previous', 'current'] as const).map((key) => {
        const value = warning[key];
        return <Fragment key={key}>
          <dt>{t(`chatStatus.${key}`)}</dt>
          <dd>{value && 'model' in value ? <>
            {!sharedProvider && <span className={classes.provider}>{providers[value.provider].label}</span>}
            <bdi className={classes.model}>{value.model}</bdi>
          </> : <bdi>{value === null ? t('chatStatus.noPersona') : value.name ?? t('chatStatus.deletedPersona')}</bdi>}</dd>
        </Fragment>;
      })}
    </dl>
  </>;
}
