import { ActionIcon, Button, FileButton, Group, Modal, Switch, TextInput } from '@mantine/core';
import { ChevronDown, Search, Settings, Upload } from 'lucide-react';
import type { BrowserPluginManifest } from '@kuroko/contracts/frontendPlugin';
import { useUnit } from 'effector-react';
import { useId, useRef, useState } from 'react';
import { $expandedPluginDetails, $pluginChangeFailed, $pluginFileError, $pluginOperationError, $pluginOperationPending, $pluginPackage, $pluginSearch,
  pluginChangeRequested, pluginDetailsToggled, pluginFileSelected, pluginInstallCancelled, pluginInstallRequested, pluginRemoveRequested, pluginSearchChanged } from './model';
import { usePlugins } from '../../modules/ModuleExtensions';
import { UiSlot } from '../../modules/UiSlot';
import { useI18n } from '../../shared/i18n/i18n';
import library from '../../shared/library/Library.module.css';
import classes from './Plugins.module.css';

type Plugin = ReturnType<typeof usePlugins>['plugins'][number];

function PackageFields({ manifest, sha256 }: { manifest: BrowserPluginManifest; sha256: string }) {
  const { t } = useI18n();
  return <>
    <div><dt>{t('plugins.version')}</dt><dd>{manifest.version}</dd></div>
    {manifest.manifestVersion === 3 && <div><dt>{t('locale.label')}</dt><dd><bdi>{manifest.locale.label}</bdi>{' '}<code dir="ltr">{manifest.locale.code}</code></dd></div>}
    <div><dt>{t('plugins.author')}</dt><dd>{manifest.author}</dd></div>
    <div><dt>{t('plugins.apiVersion')}</dt><dd>{manifest.apiVersion}</dd></div>
    <div><dt>{t('plugins.manifestVersion')}</dt><dd>{manifest.manifestVersion}</dd></div>
    <div><dt>{t('plugins.source')}</dt><dd>{manifest.source
      ? <a href={manifest.source} target="_blank" rel="noopener noreferrer">{manifest.source}</a> : t('plugins.sourceUnknown')}</dd></div>
    {manifest.documentation && <div><dt>{t('plugins.documentation')}</dt><dd>
      <a href={manifest.documentation} target="_blank" rel="noopener noreferrer">{t('plugins.openDocumentation')}</a>
    </dd></div>}
    <div><dt>{t('plugins.capabilities')}</dt><dd>{manifest.capabilities.join(', ') || t('plugins.noCapabilities')}</dd></div>
    <div className={classes.packageHash}><dt>{t('plugins.packageHash')}</dt><dd><code dir="ltr">{sha256}</code></dd></div>
  </>;
}

function PluginItem({ plugin, expanded, installationEnabled, pluginName, onDetails, onToggle, onRemove }: {
  plugin: Plugin;
  expanded: boolean;
  installationEnabled: boolean;
  pluginName: (id: string) => string;
  onDetails: () => void;
  onToggle: (enabled: boolean) => void;
  onRemove: () => void;
}) {
  const { t, pluginText } = useI18n();
  const detailsId = useId();
  const name = pluginText(plugin.name);
  const description = pluginText(plugin.description);
  const details = plugin.details && pluginText(plugin.details);
  const unmet = plugin.unavailableDependencies;
  const available = !plugin.blockedByPolicy && !plugin.blockedByServer && unmet.length === 0;
  const status = !available || plugin.failed ? 'plugins.unavailable' : plugin.enabled ? 'plugins.enabled' : 'plugins.disabled';
  const configurationRoute = plugin.id === 'kuroko.core' ? undefined : plugin.configurationRoute;
  const canToggle = !plugin.required && !plugin.serverOnly;
  return <li className={classes.item}>
    <div className={classes.row}>
      <button type="button" className={classes.summary} aria-label={t('plugins.detailsLabel', { name })}
        aria-expanded={expanded} aria-controls={detailsId} onClick={onDetails}>
        <span className={classes.identity}>
          <strong dir="auto">{name}</strong>
          <span className={classes.description} dir="auto">{description}</span>
          <code dir="ltr">{plugin.id}</code>
        </span>
        <ChevronDown size={16} className={classes.chevron} aria-hidden="true" />
      </button>
      {(configurationRoute || canToggle) && <div className={classes.actions}>
        {configurationRoute && <ActionIcon component="a" href={configurationRoute} variant="subtle" color="gray" size={40}
          aria-label={t('plugins.configureLabel', { name })} title={t('plugins.configure')}>
          <Settings size={18} aria-hidden="true" />
        </ActionIcon>}
        {canToggle && <Switch className={classes.switch} checked={Boolean(plugin.enabled || plugin.failed)} disabled={!available}
          aria-label={t('plugins.switchLabel', { name })} onChange={(event) => onToggle(event.currentTarget.checked)} />}
      </div>}
    </div>
    <div id={detailsId} className={classes.expanded} hidden={!expanded}>
      {details && details !== description && <p className={classes.longDescription} dir="auto">{details}</p>}
      <dl className={classes.metadata}>
        <div><dt>{t('plugins.status')}</dt><dd>{t(status)}{plugin.required && ` · ${t('plugins.required')}`}</dd></div>
        {plugin.server && <div><dt>{t('plugins.serverComponent')}</dt><dd>{t(`plugins.server.${plugin.server.state}`)}
          {plugin.server.activeVersion && ` · ${plugin.server.activeVersion}`}{plugin.server.reason && ` · ${plugin.server.reason}`}
          {plugin.server.pendingRestart && ` · ${t('plugins.serverRestartPending', { version: plugin.server.version })}`}</dd></div>}
        <div><dt>{t('plugins.origin')}</dt><dd>{t(plugin.source === 'builtin' ? 'plugins.builtin' : 'plugins.external')}</dd></div>
        <div><dt>{t('plugins.dependencies')}</dt><dd>{plugin.dependencies.length ? plugin.dependencies.map(pluginName).join(', ') : t('plugins.noDependencies')}</dd></div>
        {plugin.installed && <PackageFields manifest={plugin.installed.manifest} sha256={plugin.installed.sha256} />}
      </dl>
      {plugin.failed && <p role="alert" className={classes.problem}>{t('plugins.loadFailed')}</p>}
      {plugin.blockedByPolicy && <p className={classes.note}>{t('plugins.blockedByPolicy')}</p>}
      {unmet.length > 0 && <p className={classes.note}>{t('plugins.dependencyUnavailable', { ids: unmet.map(pluginName).join(', ') })}</p>}
      {plugin.installed && <p className={classes.note}>{t(plugin.installed.manifest.manifestVersion === 3 ? 'plugins.localePackHint' : 'plugins.capabilitiesHint')}</p>}
      {plugin.installed && !plugin.installed.managedByServer && installationEnabled && <Button className={classes.remove} type="button" variant="subtle" color="red" size="compact-sm" onClick={onRemove}>
        {t('plugins.remove')}
      </Button>}
    </div>
  </li>;
}

export default function PluginsPage() {
  const { t, locale, pluginText } = useI18n();
  const { plugins, hasUnsavedChanges, installationEnabled } = usePlugins();
  const [failed, changePlugin] = useUnit([$pluginChangeFailed, pluginChangeRequested]);
  const [pkg, fileError, operationError, pending, selectFile, cancelInstall, install, remove] = useUnit([
    $pluginPackage, $pluginFileError, $pluginOperationError, $pluginOperationPending, pluginFileSelected, pluginInstallCancelled, pluginInstallRequested, pluginRemoveRequested,
  ]);
  const fileReset = useRef<() => void>(null);
  const target = pkg ? plugins.find((item) => item.id === pkg.pkg.manifest.id) : undefined;
  const managedByServer = Boolean(target?.server);
  const previous = target?.installed;
  const [removeId, setRemoveId] = useState<string | null>(null);
  const removing = plugins.find(({ id }) => id === removeId);
  const closeRemove = () => setRemoveId(null);
  const closeButtonProps = { 'aria-label': t('common.close'), disabled: pending };
  const [query, expanded, setQuery, toggleDetails] = useUnit([$pluginSearch, $expandedPluginDetails, pluginSearchChanged, pluginDetailsToggled]);
  const search = useRef<HTMLInputElement>(null);
  const terms = query.trim().normalize().toLocaleLowerCase(locale).split(/\s+/).filter(Boolean);
  const visiblePlugins = plugins.filter(({ id, name, description }) => {
    const matches = [id, pluginText(name), pluginText(description)].join(' ').normalize().toLocaleLowerCase(locale);
    return terms.every((term) => matches.includes(term));
  });
  const pluginName = (id: string) => {
    const plugin = plugins.find((entry) => entry.id === id);
    return plugin ? pluginText(plugin.name) : id;
  };
  return (
    <>
      <header className="page-heading">
        <h1 tabIndex={-1}>{t('plugins.label')}</h1>
      </header>
      <div className={library['library-panel']}>
        <div className={library['library-toolbar']}>
          <TextInput ref={search} type="search" aria-label={t('plugins.search')} placeholder={t('plugins.search')}
            leftSection={<Search size={16} aria-hidden="true" />} value={query} onChange={(event) => setQuery(event.currentTarget.value)} />
          {installationEnabled && <FileButton accept=".json,application/json" resetRef={fileReset} onChange={(file) => { fileReset.current?.(); if (file) selectFile(file); }}>
            {(props) => <Button {...props} variant="default" disabled={pending}
              leftSection={<Upload size={16} aria-hidden="true" />}>{t('plugins.install')}</Button>}
          </FileButton>}
        </div>
        <UiSlot name="plugins.toolbar" className={library['library-toolbar-slot']} inline
          context={{ visibleCount: visiblePlugins.length, totalCount: plugins.length, installationEnabled }} />
        {visiblePlugins.length ? <ul className={library['library-list']} aria-label={t('plugins.label')}>
          {visiblePlugins.map((plugin) => <PluginItem key={plugin.id} plugin={plugin} expanded={expanded.has(plugin.id)}
            installationEnabled={installationEnabled} pluginName={pluginName}
            onDetails={() => toggleDetails(plugin.id)}
            onToggle={(enabled) => changePlugin({ id: plugin.id, required: plugin.required, enabled, hasUnsavedChanges, confirmMessage: t('plugins.unsavedConfirm') })}
            onRemove={() => setRemoveId(plugin.id)} />)}
        </ul> : <div className={[library['library-message'], library['library-state']].join(' ')}>
          <output>{t(terms.length ? 'plugins.noResults' : 'plugins.empty')}</output>
          {terms.length > 0 && <Button type="button" variant="default" onClick={() => { setQuery(''); search.current?.focus(); }}>
            {t('plugins.clearSearch')}
          </Button>}
        </div>}
      </div>
      {!installationEnabled && <p className={classes.catalogNote}>{t('plugins.installDisabled')}</p>}
      {fileError && <p role="alert">{t('plugins.fileInvalid')}</p>}
      {operationError && <p role="alert">{t(`error.${operationError}`)}</p>}
      {pending && <output>{t('plugins.operationPending')}</output>}
      {failed && <p role="alert">{t('plugins.saveFailed')}</p>}
      <Modal opened={pkg !== null} onClose={cancelInstall} title={t(previous ? 'plugins.updateTitle' : 'plugins.installTitle')} size="lg"
        closeOnEscape={!pending} closeOnClickOutside={!pending} closeButtonProps={closeButtonProps}>
        {pkg && <div className={classes.dialog}>
          {operationError && <p role="alert">{t(`error.${operationError}`)}</p>}
          <p tabIndex={-1} data-autofocus>{t(pkg.pkg.manifest.manifestVersion === 3 ? 'plugins.installLocalePack' : 'plugins.installWarning')}</p>
          {pkg.pkg.manifest.details && <p className={classes.longDescription} dir="auto">{pluginText(pkg.pkg.manifest.details)}</p>}
          {previous && <p>{t('plugins.updateFrom', { version: previous.manifest.version, hash: previous.sha256 })}</p>}
          <dl className={classes.metadata}>
            <div><dt>{t('plugins.pluginName')}</dt><dd dir="auto">{pluginText(pkg.pkg.manifest.name)}</dd></div>
            <div><dt>{t('plugins.pluginId')}</dt><dd><code dir="ltr">{pkg.pkg.manifest.id}</code></dd></div>
            <div><dt>{t('plugins.dependencies')}</dt><dd>{pkg.pkg.manifest.dependencies.length ? pkg.pkg.manifest.dependencies.map(pluginName).join(', ') : t('plugins.noDependencies')}</dd></div>
            <PackageFields manifest={pkg.pkg.manifest} sha256={pkg.sha256} />
          </dl>
          {pkg.pkg.manifest.manifestVersion === 1 && <p>{t('plugins.capabilitiesHint')}</p>}
          {managedByServer && <p>{t('plugins.serverManaged')}</p>}
          <Group className={classes.dialogActions} justify="flex-end" align="stretch" gap="xs" wrap="nowrap">
            <Button type="button" variant="default" disabled={pending} onClick={cancelInstall}>{t('common.cancel')}</Button>
            <Button type="button" disabled={managedByServer} loading={pending}
              onClick={() => { if (!hasUnsavedChanges || window.confirm(t('plugins.unsavedConfirm'))) install({ hasUnsavedChanges: false, confirmMessage: '', previousSha256: previous?.sha256 }); }}>
              {t(previous ? 'plugins.updateConfirm' : 'plugins.installConfirm')}
            </Button>
          </Group>
        </div>}
      </Modal>
      <Modal opened={removing !== undefined} onClose={closeRemove} title={t('plugins.removeTitle')}
        closeOnEscape={!pending} closeOnClickOutside={!pending} closeButtonProps={closeButtonProps}>
        <div className={classes.dialog}>
          {operationError && <p role="alert">{t(`error.${operationError}`)}</p>}
          <p>{t('plugins.removeBody')}</p>
          <Group className={classes.dialogActions} justify="flex-end" align="stretch" gap="xs" wrap="nowrap">
            <Button type="button" variant="default" data-autofocus disabled={pending} onClick={closeRemove}>{t('common.cancel')}</Button>
            {removing?.installed && <Button type="button" color="red" loading={pending}
              onClick={() => { if (!hasUnsavedChanges || window.confirm(t('plugins.unsavedConfirm'))) remove({ id: removing.id, sha256: removing.installed!.sha256, hasUnsavedChanges: false, confirmMessage: '' }); }}>
              {t('plugins.removeConfirm')}
            </Button>}
          </Group>
        </div>
      </Modal>
    </>
  );
}
