import { ActionIcon, Button, Group, Switch, TextInput } from '@mantine/core';
import { useUnit } from 'effector-react';
import { Plus, Search, X } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { $activeSession } from '../../platform/session/model';
import { useI18n } from '../../shared/i18n/i18n';
import { LocalizedText } from '../../shared/i18n/LocalizedText';
import { FileTransferButtons, ImportFeedback } from '../../shared/file-transfer/FileTransfer';
import libraryClasses from '../../shared/library/Library.module.css';
import { LibraryItemActionsSlot, LibraryItemSlot, LibraryToolbarSlot } from '../../shared/library/LibrarySlots';
import { $subagentSetupNeeded } from '../tools/model';
import { AgentEditor } from './AgentEditor';
import {
  $agentAvailability, $agentEditing, $agentLibrary, $agentRemoved, $agentSearch,
  agentAvailabilityChanged, agentEditorOpened, agentSearchChanged, agentsOpened, agentTransfer,
} from './model';
import classes from './Agents.module.css';

export default function Agents() {
  const { t, locale } = useI18n();
  const [library, session, setupNeeded, open, editing, removed, edit] = useUnit([
    $agentLibrary, $activeSession, $subagentSetupNeeded, agentsOpened, $agentEditing, $agentRemoved, agentEditorOpened,
  ]);
  const [transfer, request] = useUnit([agentTransfer.$state, agentTransfer.requested]);
  const [query, search, availability, toggle] = useUnit([$agentSearch, agentSearchChanged, $agentAvailability, agentAvailabilityChanged]);
  const content = useRef<HTMLElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => { open(); }, [open, session]);
  useEffect(() => { content.current?.querySelector('h1')?.focus(); }, [editing]);

  const ready = library.status === 'ready';
  const searchKey = (text: string) => text.normalize().toLocaleLowerCase(locale);
  const needle = searchKey(query.trim());
  const agents = library.agents.filter(({ name, description }) => searchKey(name).includes(needle) || searchKey(description).includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name, locale));
  const stale = availability.error === 'agent_conflict' || availability.error === 'agent_not_found';

  return <section ref={content} className={classes['agents-page']} aria-labelledby="agents-title">
    {editing && session ? <AgentEditor /> : <>
      <header className={['page-heading', classes['agents-heading']].join(' ')}>
        <div>
          <h1 id="agents-title" tabIndex={-1}>{t('agents.label')}</h1>
          <p>{t('agents.description')}</p>
        </div>
        {ready && <Group gap="xs">
          <FileTransferButtons pending={transfer.pending} exportDisabled={!library.agents.length}
            onImport={(file) => request({ kind: 'import', file })} onExport={() => request({ kind: 'export' })} />
          <Button leftSection={<Plus size={16} strokeWidth={1.5} aria-hidden="true" />} onClick={() => edit(undefined)}>{t('agents.create')}</Button>
        </Group>}
      </header>
      <ImportFeedback {...transfer} />
      {setupNeeded && <p className={classes['agents-setup']}>
        <LocalizedText id="agents.setup" values={{ tools: <a href="#tools">{t('tools.label')}</a> }} />
      </p>}
      <output className={classes['agents-status']}>
        {(library.status === 'idle' || library.status === 'loading') && t('agents.loading')}
        {removed && t('agents.removed')}
      </output>
      {library.error && <div className={classes['agents-load-error']}>
        <p className={classes['agents-error']} role="alert">{t(`error.${library.error}`)}</p>
        <Button variant="default" onClick={open}>{t('common.retryLoad')}</Button>
      </div>}
      {availability.error && <div className={classes['agents-load-error']}>
        <p className={classes['agents-error']} role="alert">{t(stale ? 'agents.availabilityStale' : `error.${availability.error}`)}</p>
        {stale && <Button variant="default" disabled={Boolean(transfer.pending || availability.pending.size)}
          onClick={open}>{t('agents.reloadList')}</Button>}
      </div>}
      {ready && <div className={libraryClasses['library-panel']}>
        {library.agents.length > 0 && <div className={libraryClasses['library-toolbar']}>
          <TextInput ref={searchInput} className={classes['agents-search']} type="search" aria-label={t('agents.search')} placeholder={t('agents.searchPlaceholder')}
            value={query} onChange={(event) => search(event.currentTarget.value)} leftSection={<Search size={16} aria-hidden="true" />}
            rightSection={query && <ActionIcon type="button" variant="subtle" color="gray" aria-label={t('agents.clearSearch')} onClick={() => {
              search('');
              searchInput.current?.focus();
            }}><X size={16} aria-hidden="true" /></ActionIcon>} />
        </div>}
        <LibraryToolbarSlot entity="agent" total={agents.length} filtered={Boolean(needle)} />
        {agents.length ? <ul className={libraryClasses['library-list']} aria-label={t('agents.label')}>
          {agents.map((agent) => {
            const pending = availability.pending.has(agent.id);
            return <li className={classes['agents-row']} key={agent.id}>
              <div className={classes['agents-copy']}>
                <h2><bdi>{agent.name}</bdi></h2>
                <p id={`agent-description-${agent.id}`} dir="auto">{agent.description}</p>
                {agent.descriptionIssue && <p className={classes['agents-error']}>{t('agents.descriptionTemplateInvalid')}</p>}
              </div>
              <div className={classes['agents-row-actions']}>
                <LibraryItemActionsSlot entity="agent" id={agent.id} title={agent.name} />
                <Switch label={t('agents.modelAccess')} aria-label={t('agents.modelAccessNamed', { name: agent.name })}
                  checked={agent.enabled} aria-disabled={pending || undefined} aria-busy={pending || undefined}
                  onChange={(event) => toggle({ id: agent.id, enabled: event.currentTarget.checked })} />
                <Button variant="default" aria-label={t('agents.editNamed', { name: agent.name })}
                  aria-describedby={`agent-description-${agent.id}`} disabled={pending} onClick={() => edit(agent)}>
                  {t('agents.edit')}
                </Button>
              </div>
              <LibraryItemSlot entity="agent" id={agent.id} title={agent.name} />
            </li>;
          })}
        </ul> : <output className={libraryClasses['library-message']}>
          {t(library.agents.length ? 'agents.noResults' : 'agents.empty')}
        </output>}
      </div>}
    </>}
  </section>;
}
