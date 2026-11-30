import { Button, FileButton, Modal, Switch } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useRef, useState } from 'react';
import { $pluginChangeFailed, pluginChangeRequested, $pluginFileError, $pluginOperationError, $pluginOperationPending, $pluginPackage, pluginFileSelected, pluginInstallCancelled, pluginInstallRequested, pluginRemoveRequested } from './model';
import { usePlugins } from '../../modules/ModuleExtensions';
import { translatePluginText, useI18n } from '../../shared/i18n/i18n';
import classes from './Plugins.module.css';

export default function PluginsPage() {
  const { t, locale } = useI18n();
  const { plugins, hasUnsavedChanges, installationEnabled } = usePlugins();
  const [failed, changePlugin] = useUnit([$pluginChangeFailed, pluginChangeRequested]);
  const [pkg, fileError, operationError, pending, selectFile, cancelInstall, install, remove] = useUnit([
    $pluginPackage, $pluginFileError, $pluginOperationError, $pluginOperationPending, pluginFileSelected, pluginInstallCancelled, pluginInstallRequested, pluginRemoveRequested,
  ]);
  const fileReset = useRef<() => void>(null);
  const previous = pkg ? plugins.find((item) => item.id === pkg.pkg.manifest.id)?.installed : undefined;
  const [removeId, setRemoveId] = useState<string | null>(null);
  const removing = plugins.find(({ id }) => id === removeId);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = plugins.find(({ id }) => id === selectedId);
  const pluginName = (id: string) => {
    const plugin = plugins.find((entry) => entry.id === id);
    return plugin ? translatePluginText(plugin.name, locale) : id;
  };
  return (
    <>
      <header className="page-heading">
        <h1 tabIndex={-1}>{t('plugins.label')}</h1>
        <p>{t('plugins.description')}</p>
      </header>
      {installationEnabled ? <FileButton accept=".json,application/json" resetRef={fileReset} onChange={(file) => { fileReset.current?.(); if (file) selectFile(file); }}>
        {(props) => <Button {...props} mb="md" variant="default" disabled={pending}>{t('plugins.install')}</Button>}
      </FileButton> : <p>{t('plugins.installDisabled')}</p>}
      {fileError && <p role="alert">{t('plugins.fileInvalid')}</p>}
      {operationError && <p role="alert">{t(`error.${operationError}`)}</p>}
      {pending && <output>{t('plugins.operationPending')}</output>}
      {failed && <p role="alert">{t('plugins.saveFailed')}</p>}
      <ul className={classes.list}>
        {plugins.map((plugin) => (
          <li key={plugin.id} className={classes.item}>
            <div className={classes.heading}>
              <div className={classes.name}>
                <h2>{translatePluginText(plugin.name, locale)}</h2>
                {plugin.required && <span>{t('plugins.builtin')}</span>}
              </div>
              <Switch className={classes.toggle} checked={plugin.enabled || plugin.failed} disabled={plugin.required || plugin.blockedByPolicy || plugin.unavailableDependencies.length > 0}
                label={t(plugin.enabled ? 'plugins.enabled' : 'plugins.disabled')}
                aria-label={t('plugins.switchLabel', { name: translatePluginText(plugin.name, locale) })}
                onChange={(event) => changePlugin({ id: plugin.id, required: plugin.required, enabled: event.currentTarget.checked, hasUnsavedChanges, confirmMessage: t('plugins.unsavedConfirm') })} />
            </div>
            <p>{translatePluginText(plugin.description, locale)}</p>
            {plugin.failed && <p role="alert">{t('plugins.loadFailed')}</p>}
            {plugin.blockedByPolicy && <p>{t('plugins.blockedByPolicy')}</p>}
            {plugin.unavailableDependencies.length > 0 && <p>{t('plugins.dependencyUnavailable', { ids: plugin.unavailableDependencies.map(pluginName).join(', ') })}</p>}
            <div className={classes.footer}>
              <code>{plugin.id}</code>
              {plugin.installed && installationEnabled && <Button variant="subtle" color="red" size="compact-sm" onClick={() => setRemoveId(plugin.id)}>{t('plugins.remove')}</Button>}
              <Button variant="subtle" size="compact-sm" aria-label={t('plugins.detailsLabel', { name: translatePluginText(plugin.name, locale) })}
                onClick={() => setSelectedId(plugin.id)}>{t('plugins.details')}</Button>
            </div>
          </li>
        ))}
      </ul>
      <Modal opened={selected !== undefined} onClose={() => setSelectedId(null)}
        title={selected ? translatePluginText(selected.name, locale) : ''} closeButtonProps={{ 'aria-label': t('common.close') }} centered>
        {selected && <div className={classes.details}>
          <p>{translatePluginText(selected.details ?? selected.description, locale)}</p>
          <dl>
            <div><dt>{t('plugins.status')}</dt><dd>{t(selected.failed || selected.blockedByPolicy || selected.unavailableDependencies.length > 0 ? 'plugins.unavailable' : selected.enabled ? 'plugins.enabled' : 'plugins.disabled')}</dd></div>
            <div><dt>{t('plugins.pluginId')}</dt><dd><code>{selected.id}</code></dd></div>
            {selected.installed && <>
              <div><dt>{t('plugins.version')}</dt><dd>{selected.installed.manifest.version}</dd></div>
              <div><dt>{t('plugins.author')}</dt><dd>{selected.installed.manifest.author}</dd></div>
              <div><dt>{t('plugins.source')}</dt><dd>{selected.installed.manifest.source ?? t('plugins.sourceUnknown')}</dd></div>
              <div><dt>{t('plugins.capabilities')}</dt><dd>{selected.installed.manifest.capabilities.join(', ') || t('plugins.noCapabilities')}</dd></div>
              <div><dt>{t('plugins.packageHash')}</dt><dd><code>{selected.installed.sha256}</code></dd></div>
            </>}
            <div><dt>{t('plugins.dependencies')}</dt><dd>{selected.dependencies.length ? selected.dependencies.map(pluginName).join(', ') : t('plugins.noDependencies')}</dd></div>
          </dl>
          {selected.failed && <p role="alert">{t('plugins.loadFailed')}</p>}
          {selected.blockedByPolicy && <p>{t('plugins.blockedByPolicy')}</p>}
          {selected.installed && <p>{t('plugins.capabilitiesHint')}</p>}
          {selected.unavailableDependencies.length > 0 && <p>{t('plugins.dependencyUnavailable', { ids: selected.unavailableDependencies.map(pluginName).join(', ') })}</p>}
        </div>}
      </Modal>
      <Modal opened={pkg !== null} onClose={cancelInstall} title={t(previous ? 'plugins.updateTitle' : 'plugins.installTitle')} closeButtonProps={{ 'aria-label': t('common.close') }} centered>
        {pkg && <div className={classes.details}>
          {operationError && <p role="alert">{t(`error.${operationError}`)}</p>}
          <p>{t('plugins.installWarning')}</p>
          {previous && <p>{t('plugins.updateFrom', { version: previous.manifest.version, hash: previous.sha256 })}</p>}
          <dl>
            <div><dt>{t('plugins.label')}</dt><dd>{pkg.pkg.manifest.name[locale]}</dd></div>
            <div><dt>{t('plugins.pluginId')}</dt><dd><code>{pkg.pkg.manifest.id}</code></dd></div>
            <div><dt>{t('plugins.version')}</dt><dd>{pkg.pkg.manifest.version}</dd></div>
            <div><dt>{t('plugins.author')}</dt><dd>{pkg.pkg.manifest.author}</dd></div>
            <div><dt>{t('plugins.source')}</dt><dd>{pkg.pkg.manifest.source ?? t('plugins.sourceUnknown')}</dd></div>
            <div><dt>{t('plugins.capabilities')}</dt><dd>{pkg.pkg.manifest.capabilities.join(', ') || t('plugins.noCapabilities')}</dd></div>
            <div><dt>{t('plugins.dependencies')}</dt><dd>{pkg.pkg.manifest.dependencies.length ? pkg.pkg.manifest.dependencies.map(pluginName).join(', ') : t('plugins.noDependencies')}</dd></div>
            <div><dt>{t('plugins.packageHash')}</dt><dd><code>{pkg.sha256}</code></dd></div>
          </dl>
          <p>{t('plugins.capabilitiesHint')}</p>
          <Button onClick={() => { if (!hasUnsavedChanges || window.confirm(t('plugins.unsavedConfirm'))) install({ hasUnsavedChanges: false, confirmMessage: '', previousSha256: previous?.sha256 }); }} loading={pending}>{t(previous ? 'plugins.updateConfirm' : 'plugins.installConfirm')}</Button>
        </div>}
      </Modal>
      <Modal opened={removing !== undefined} onClose={() => setRemoveId(null)} title={t('plugins.removeTitle')} closeButtonProps={{ 'aria-label': t('common.close') }} centered>
        {operationError && <p role="alert">{t(`error.${operationError}`)}</p>}
        <p>{t('plugins.removeBody')}</p>
        {removing?.installed && <Button color="red" loading={pending} onClick={() => { if (!hasUnsavedChanges || window.confirm(t('plugins.unsavedConfirm'))) remove({ id: removing.id, sha256: removing.installed!.sha256, hasUnsavedChanges: false, confirmMessage: '' }); }}>{t('plugins.removeConfirm')}</Button>}
      </Modal>
    </>
  );
}
