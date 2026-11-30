import { Button, Modal, Switch } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useState } from 'react';
import { $pluginChangeFailed, pluginChangeRequested } from './model';
import { usePlugins } from '../../modules/ModuleExtensions';
import { useI18n } from '../../shared/i18n/i18n';
import classes from './Plugins.module.css';

export default function PluginsPage() {
  const { t } = useI18n();
  const { plugins, hasUnsavedChanges } = usePlugins();
  const [failed, changePlugin] = useUnit([$pluginChangeFailed, pluginChangeRequested]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = plugins.find(({ id }) => id === selectedId);
  const pluginName = (id: string) => {
    const plugin = plugins.find((entry) => entry.id === id);
    return plugin ? t(plugin.name) : id;
  };
  return (
    <>
      <header className="page-heading">
        <h1 tabIndex={-1}>{t('plugins.label')}</h1>
        <p>{t('plugins.description')}</p>
      </header>
      {failed && <p role="alert">{t('plugins.saveFailed')}</p>}
      <ul className={classes.list}>
        {plugins.map((plugin) => (
          <li key={plugin.id} className={classes.item}>
            <div className={classes.heading}>
              <div className={classes.name}>
                <h2>{t(plugin.name)}</h2>
                {plugin.required && <span>{t('plugins.builtin')}</span>}
              </div>
              <Switch className={classes.toggle} checked={plugin.enabled} disabled={plugin.required || plugin.unavailableDependencies.length > 0}
                label={t(plugin.enabled ? 'plugins.enabled' : 'plugins.disabled')}
                aria-label={t('plugins.switchLabel', { name: t(plugin.name) })}
                onChange={(event) => changePlugin({ id: plugin.id, required: plugin.required, enabled: event.currentTarget.checked, hasUnsavedChanges, confirmMessage: t('plugins.unsavedConfirm') })} />
            </div>
            <p>{t(plugin.description)}</p>
            {plugin.unavailableDependencies.length > 0 && <p>{t('plugins.dependencyUnavailable', { ids: plugin.unavailableDependencies.map(pluginName).join(', ') })}</p>}
            <div className={classes.footer}>
              <code>{plugin.id}</code>
              <Button variant="subtle" size="compact-sm" aria-label={t('plugins.detailsLabel', { name: t(plugin.name) })}
                onClick={() => setSelectedId(plugin.id)}>{t('plugins.details')}</Button>
            </div>
          </li>
        ))}
      </ul>
      <Modal opened={selected !== undefined} onClose={() => setSelectedId(null)}
        title={selected ? t(selected.name) : ''} closeButtonProps={{ 'aria-label': t('common.close') }} centered>
        {selected && <div className={classes.details}>
          <p>{t(selected.details ?? selected.description)}</p>
          <dl>
            <div><dt>{t('plugins.status')}</dt><dd>{t(selected.unavailableDependencies.length > 0 ? 'plugins.unavailable' : selected.enabled ? 'plugins.enabled' : 'plugins.disabled')}</dd></div>
            <div><dt>{t('plugins.pluginId')}</dt><dd><code>{selected.id}</code></dd></div>
            <div><dt>{t('plugins.dependencies')}</dt><dd>{selected.dependencies.length ? selected.dependencies.map(pluginName).join(', ') : t('plugins.noDependencies')}</dd></div>
          </dl>
          {selected.unavailableDependencies.length > 0 && <p>{t('plugins.dependencyUnavailable', { ids: selected.unavailableDependencies.map(pluginName).join(', ') })}</p>}
        </div>}
      </Modal>
    </>
  );
}
