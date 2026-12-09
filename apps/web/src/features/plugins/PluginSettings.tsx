import { Tabs } from '@mantine/core';
import { useEffect, useState } from 'react';
import { usePlugins } from '../../modules/ModuleExtensions';
import { ModuleView } from '../../modules/ModuleView';
import { UiSlot } from '../../modules/UiSlot';
import { readReloadedSettingsTab, takeReloadedSettingsTab } from '../../modules/settingsNavigation';
import { useI18n } from '../../shared/i18n/i18n';
import { BackButton } from '../../shared/navigation/BackButton';
import classes from './Plugins.module.css';

export function PluginSettings({ id }: { id: string }) {
  const { t, pluginText } = useI18n();
  const { plugins } = usePlugins();
  const plugin = plugins.find((item) => item.id === id);
  const tabs = plugin?.settingsTabs;
  const [selected, select] = useState<string | null>(() => readReloadedSettingsTab() ?? null);
  const current = tabs?.find(({ key }) => key === selected) ?? tabs?.[0];
  useEffect(() => { takeReloadedSettingsTab(); }, []);

  function renderTab(tab: NonNullable<typeof current>) {
    return <>
      <ModuleView entry={tab} />
      <UiSlot name="settings.panel" className={classes.settingsExtension} context={{ tabKey: tab.key, pluginId: id }} />
    </>;
  }

  return <>
    <div className={classes.settingsNav}><BackButton label={t('plugins.back')} href="#plugins" /></div>
    <header className="page-heading">
      <h1 tabIndex={-1}>{plugin ? pluginText(plugin.name) : t('plugins.label')}</h1>
      {plugin && <p>{pluginText(plugin.description)}</p>}
    </header>
    {tabs && current && (tabs.length === 1 ? renderTab(current) :
      <Tabs value={current.key} onChange={select} keepMounted={false} color="var(--kr-accent)">
        <Tabs.List aria-label={t('settings.tabs')}>
          {tabs.map(({ key, label }) => <Tabs.Tab key={key} value={key}>{pluginText(label)}</Tabs.Tab>)}
        </Tabs.List>
        {tabs.map((tab) => <Tabs.Panel key={tab.id} value={tab.key} pt="lg">{renderTab(tab)}</Tabs.Panel>)}
      </Tabs>)}
  </>;
}
