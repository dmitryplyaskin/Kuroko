import { Tabs } from '@mantine/core';
import { ArrowLeft } from 'lucide-react';
import { useEffect, useState } from 'react';
import { usePlugins } from '../../modules/ModuleExtensions';
import { ModuleView } from '../../modules/ModuleView';
import { readReloadedSettingsTab, takeReloadedSettingsTab } from '../../modules/settingsNavigation';
import { translatePluginText, useI18n } from '../../shared/i18n/i18n';
import classes from './Plugins.module.css';

export function PluginSettings({ id }: { id: string }) {
  const { t, locale } = useI18n();
  const { plugins } = usePlugins();
  const plugin = plugins.find((item) => item.id === id);
  const tabs = plugin?.settingsTabs;
  const [selected, select] = useState<string | null>(() => readReloadedSettingsTab() ?? null);
  const current = tabs?.find(({ key }) => key === selected) ?? tabs?.[0];
  useEffect(() => { takeReloadedSettingsTab(); }, []);

  return <>
    <a className={classes.back} href="#plugins"><ArrowLeft size={16} aria-hidden="true" />{t('plugins.back')}</a>
    <header className="page-heading">
      <h1 tabIndex={-1}>{plugin ? translatePluginText(plugin.name, locale) : t('plugins.label')}</h1>
      {plugin && <p>{translatePluginText(plugin.description, locale)}</p>}
    </header>
    {tabs && current && (tabs.length === 1 ? <ModuleView entry={current} /> :
      <Tabs value={current.key} onChange={select} keepMounted={false} color="var(--kr-accent)">
        <Tabs.List aria-label={t('settings.tabs')}>
          {tabs.map(({ key, label }) => <Tabs.Tab key={key} value={key}>{translatePluginText(label, locale)}</Tabs.Tab>)}
        </Tabs.List>
        {tabs.map((tab) => <Tabs.Panel key={tab.id} value={tab.key} pt="lg"><ModuleView entry={tab} /></Tabs.Panel>)}
      </Tabs>)}
  </>;
}
