import { ActionIcon, Button, Group, NativeSelect, Switch, TextInput } from '@mantine/core';
import { providers } from '@kuroko/contracts/connectionSettings';
import { toolIds, type ToolId } from '@kuroko/contracts/tools';
import { toolDeclaration } from '@kuroko/tool-runtime';
import { useUnit } from 'effector-react';
import { ChevronDown, Power, Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { UiSlot } from '../../modules/UiSlot';
import { useI18n } from '../../shared/i18n/i18n';
import { AgentToolPicker } from './AgentToolPicker';
import { groupTools, tools } from './catalog';
import {
  $temporaryAgentToolsSelection, $toolSettings, temporaryAgentToolsChanged, temporaryAgentToolsResetRequested,
  temporaryAgentToolsSaveRequested, toolManagerOpened, toolPresetControls, toolSettingChanged, toolSettingsChangeFx, toolSettingsRetried,
  toolTransfer,
} from './model';
import { FileTransferButtons, ImportFeedback } from '../../shared/file-transfer/FileTransfer';
import library from '../../shared/library/Library.module.css';
import { PresetControls } from '../../shared/presets/PresetControls';
import { ToolDefinitionDetails } from '../../shared/tool-definition/ToolDefinitionDetails';
import { ToolGroup, useToolGroupDisclosure } from './ToolGroup';
import classes from './ToolManager.module.css';

export default function ToolManager() {
  const { t, locale, number } = useI18n();
  const { settings, toggle, change, retry, open } = useUnit({
    settings: $toolSettings, toggle: toolSettingChanged, change: toolSettingsChangeFx, retry: toolSettingsRetried, open: toolManagerOpened,
  });
  const [transfer, request] = useUnit([toolTransfer.$state, toolTransfer.requested]);
  useEffect(() => { open(); }, [open]);
  const [search, setSearch] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const query = search.trim().normalize('NFKC').toLocaleLowerCase(locale);
  const disclosure = useToolGroupDisclosure(Boolean(query));
  const terms = query.split(/\s+/);
  const groups = groupTools(toolIds, (id, label) => {
    if (!query) return true;
    const tool = tools[id];
    const text = `${t(label)} ${t(tool.label)} ${id} ${t(tool.description)} ${toolDeclaration(id).description ?? ''}`.normalize('NFKC').toLocaleLowerCase(locale);
    return terms.every((term) => text.includes(term));
  });
  const disabled = settings.status !== 'ready' || Boolean(transfer.pending);
  const subagentOptions = settings.subagent?.presets.map(({ id, name, model, provider }) => ({
    value: id, label: `${name} · ${provider === 'custom' ? t('connection.custom') : providers[provider].label} · ${model}`,
  })) ?? [];

  function changeSearch(value: string) {
    setSearch(value);
    disclosure.resetSearch();
  }

  function clearSearch() {
    changeSearch('');
    searchInput.current?.focus();
  }

  return (
    <section className={classes['tool-manager']} aria-labelledby="tools-title">
      <header className={`page-heading ${library['library-heading']}`}>
        <div>
          <h1 id="tools-title" tabIndex={-1}>{t('tools.label')}</h1>
          <p>{t('tools.description')}</p>
        </div>
        <Group gap="xs">
          <FileTransferButtons pending={transfer.pending} disabled={settings.status !== 'ready'}
            onImport={(file) => request({ kind: 'import', file })}
            onExport={() => request({ kind: 'export', name: t('transfer.currentTools') })} />
        </Group>
      </header>
      <ImportFeedback {...transfer} />
      <PresetControls presets={settings.presets} selectedId={settings.activePresetId} disabled={disabled} onExport={(id) => request({ kind: 'export', id })}
        model={toolPresetControls} />
      {settings.status === 'loading' && <output className={classes['tool-manager-status']}>{t('tools.loading')}</output>}
      {settings.error && (
        <div className={classes['tool-manager-status']}>
          <p role="alert">{t(`error.${settings.error}`)}</p>
          {settings.status === 'loadError' && <Button variant="default" onClick={retry}>{t('common.retryLoad')}</Button>}
        </div>
      )}
      {settings.status === 'ready' && <UiSlot key={settings.activePresetId} name="tools.panel"
        context={{ presetId: settings.activePresetId, enabledCount: settings.enabled.length }} />}
      <div className={classes['tool-manager-panel']}>
        <div className={classes['tool-manager-toolbar']}>
          <TextInput ref={searchInput} type="search" className={classes['tool-manager-search']} value={search} aria-label={t('tools.search')}
            placeholder={t('tools.search')} onChange={(event) => changeSearch(event.currentTarget.value)}
            leftSection={<Search size={16} aria-hidden="true" />}
            rightSection={search && <ActionIcon variant="subtle" color="gray" aria-label={t('tools.clearSearch')} onClick={clearSearch}>
              <X size={16} aria-hidden="true" />
            </ActionIcon>} />
          <div className={classes['tool-manager-actions']}>
            <output className={classes['tool-manager-count']}>{t('tools.enabledCount', {
              enabled: number.format(settings.enabled.length), total: number.format(toolIds.length),
            })}</output>
            <Button variant="default" disabled={disabled || !settings.enabled.length} leftSection={<Power size={16} aria-hidden="true" />}
              onClick={() => void change({ kind: 'clear' }).catch(() => {})}>{t('tools.disableAll')}</Button>
          </div>
        </div>
        {groups.length ? groups.map(({ id: group, label, items, allItems }) => {
          const title = t(label);
          const enabledCount = allItems.filter((id) => settings.enabled.includes(id)).length;
          return <ToolGroup key={group} className={classes['tool-manager-group']} title={title}
            status={t('tools.enabledCount', { enabled: number.format(enabledCount), total: number.format(allItems.length) })}
            expanded={disclosure.isExpanded(group)} onToggle={() => disclosure.toggle(group)}
            action={{ label: t('tools.disableGroup'), accessibleLabel: t('tools.disableNamedGroup', { name: title }),
              disabled: disabled || !enabledCount, run: () => void change({ kind: 'disable', ids: allItems }).catch(() => {}) }}>
            <ul className={classes['tool-manager-list']}>
              {items.map((id) => <ToolRow key={id} id={id} enabled={settings.enabled.includes(id)} disabled={disabled}
                configuration={id === 'subagent' && <>
                  <NativeSelect
                    label={t('tools.delegatePreset')}
                    description={t(subagentOptions.length ? 'tools.delegatePresetHint' : 'tools.delegatePresetEmpty')}
                    disabled={disabled || !subagentOptions.length}
                    value={settings.subagent?.presetId ?? ''}
                    data={[{ value: '', label: t('tools.delegatePresetNone') }, ...subagentOptions]}
                    onChange={({ currentTarget: { value } }) => void change({ kind: 'subagent', presetId: value || null }).catch(() => {})}
                  />
                  <TemporaryAgentTools disabled={disabled} />
                </>}
                onToggle={(enabled) => toggle({ id, enabled })} />)}
            </ul>
          </ToolGroup>;
        }) : <div className={classes['tool-manager-empty']}>
          <output>{t('tools.noResults')}</output>
          <Button variant="subtle" onClick={clearSearch}>{t('tools.clearSearch')}</Button>
        </div>}
      </div>
    </section>
  );
}

function TemporaryAgentTools({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const [{ selection, dirty, configured }, change, save, reset] = useUnit([
    $temporaryAgentToolsSelection, temporaryAgentToolsChanged, temporaryAgentToolsSaveRequested, temporaryAgentToolsResetRequested,
  ]);

  return <section className={classes['temporary-agent-tools']} aria-labelledby="temporary-agent-tools-title">
    <h3 id="temporary-agent-tools-title">{t('tools.temporaryAgentTools')}</h3>
    <p>{t(configured ? 'tools.temporaryToolsCustom' : 'tools.temporaryToolsInherited')}</p>
    <AgentToolPicker selected={selection} disabled={disabled} onChange={change} />
    <div className={classes['temporary-agent-actions']}>
      {(configured || dirty) && <Button variant="default" disabled={disabled} onClick={reset}>{t('tools.temporaryToolsReset')}</Button>}
      <Button disabled={disabled || !dirty} onClick={save}>
        {t('tools.temporaryToolsSave')}
      </Button>
    </div>
  </section>;
}

function ToolRow({ id, enabled, disabled, configuration, onToggle }: {
  id: ToolId;
  enabled: boolean;
  disabled: boolean;
  configuration?: ReactNode;
  onToggle: (enabled: boolean) => void;
}) {
  const { t } = useI18n();
  const { icon: Icon, label, description, parameters, example } = tools[id];
  const name = t(label);
  const descriptionId = useId();
  const [expanded, setExpanded] = useState(false);

  return <li className={classes['tool-manager-row']} data-enabled={enabled || undefined}>
    <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className={classes['tool-manager-summary']} aria-describedby={descriptionId}>
        <span className={classes['tool-manager-icon']} aria-hidden="true"><Icon size={18} /></span>
        <span className={classes['tool-manager-copy']}>
          <strong>{name}</strong>
          <span id={descriptionId} aria-hidden="true">{t(description)}</span>
        </span>
        <ChevronDown size={16} className={classes['tool-manager-chevron']} aria-hidden="true" />
      </summary>
      <div className={classes['tool-manager-details']}>
        <div className={classes['tool-manager-details-heading']}>
          <h3>{t('tools.parameters')}</h3>
          <code>{id}</code>
        </div>
        <dl>
          {parameters.map(({ name, description }) => (
            <div key={name}>
              <dt><code>{name}</code></dt>
              <dd>{t(description)}</dd>
            </div>
          ))}
        </dl>
        <pre aria-label={t('tools.example')}>{JSON.stringify(example, null, 2)}</pre>
        <ToolDefinitionDetails tool={toolDeclaration(id)} heading={t('tools.modelDefinition')}
          hint={id === 'subagent' ? t('tools.modelDefinitionSubagent') : undefined} />
        {configuration}
        {expanded && <UiSlot name="tools.item" context={{ toolId: id, enabled }} />}
      </div>
    </details>
    <Switch className={classes['tool-manager-switch']} aria-label={t('tools.toggle', { name })} checked={enabled}
      disabled={disabled} onChange={(event) => onToggle(event.currentTarget.checked)} />
  </li>;
}
