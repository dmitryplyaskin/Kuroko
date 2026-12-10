import { useI18n } from '../../shared/i18n/i18n';
import { NativeSelect, Tabs } from '@mantine/core';
import { useEffect } from 'react';
import { ModuleIcon } from '../../modules/ModuleIcon';
import { ModuleView } from '../../modules/ModuleView';
import { UiSlot } from '../../modules/UiSlot';
import { takeReloadedSettingsTab, useSettingsNavigation } from '../../modules/settingsNavigation';
import classes from './Settings.module.css';

export default function SettingsPage() {
  const { t, pluginText } = useI18n();
  const { tabs, selectedKey, selectTab } = useSettingsNavigation();
  const description = tabs.find(({ key }) => key === selectedKey)?.description;

  useEffect(() => {
    const key = takeReloadedSettingsTab();
    if (key) selectTab(key);
  }, [selectTab]);

  return (
    <>
      <header className="page-heading">
        <h1 tabIndex={-1}>{t('settings.label')}</h1>
        {description && <p>{pluginText(description)}</p>}
      </header>
      <NativeSelect className={classes.mobileSelect} aria-label={t('settings.tabs')} value={selectedKey}
        data={tabs.map(({ key, label }) => ({ value: key, label: pluginText(label) }))}
        onChange={({ currentTarget }) => selectTab(currentTarget.value)} />
      <Tabs value={selectedKey} onChange={(key) => {
          if (key !== null) selectTab(key);
        }} keepMounted={false} color="var(--kr-accent)"
        classNames={{ list: classes.list, tab: classes.tab }} styles={{ panel: { paddingBlockStart: 26 } }}>
        <Tabs.List aria-label={t('settings.tabs')}>
          {tabs.map(({ id, key, label, icon }) => (
            <Tabs.Tab key={id} value={key} leftSection={icon && <ModuleIcon name={icon} size={17} />}>{pluginText(label)}</Tabs.Tab>
          ))}
        </Tabs.List>
        {tabs.map((tab) => (
          <Tabs.Panel key={tab.id} value={tab.key}>
            <ModuleView entry={tab} />
            <UiSlot name="settings.panel" className={classes.extension} context={{ tabKey: tab.key, pluginId: null }} />
          </Tabs.Panel>
        ))}
      </Tabs>
    </>
  );
}
