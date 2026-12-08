import { useI18n } from '../shared/i18n/i18n';
import { Activity, useCallback, useEffect, useMemo, useRef, type ReactElement } from 'react';
import { Tooltip } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react';
import type { User } from '@kuroko/contracts/auth';
import { useUnit } from 'effector-react';
import { UpdateNotice } from '../features/updates/UpdateNotice';
import { ModuleIcon } from '../modules/ModuleIcon';
import { ModuleExtensionsProvider } from '../modules/ModuleExtensions';
import { ModuleView } from '../modules/ModuleView';
import { UiSlot } from '../modules/UiSlot';
import type { ModuleRegistry, RegisteredScreen } from '../modules/registry';
import { SettingsNavigationProvider } from '../modules/settingsNavigation';
import { isConfirmedReload } from '../platform/browser/reload';
import { Profile } from './account/Profile';
import { Brand } from './Brand';
import { $menuCollapsed, menuToggled, type WorkspaceModel } from './workspaceModel';
import './workspace.css';

function Screen({ entry, active }: { entry: RegisteredScreen; active: boolean }) {
  const container = useRef<HTMLDivElement>(null);
  const focusHeading = useCallback(() => {
    container.current?.querySelector<HTMLHeadingElement>('h1:not([data-plugin-slot] h1)')?.focus({
      preventScroll: entry.layout === 'viewport',
    });
  }, [entry.layout]);

  const view = <>
    {entry.layout !== 'viewport' && <UiSlot name="workspace.page.top" className="workspace-page-top-slot"
      context={{ screenId: entry.id, route: entry.route }} />}
    <ModuleView entry={entry} onReady={focusHeading} />
    {entry.layout !== 'viewport' && <UiSlot name="workspace.page" className="workspace-page-slot"
      context={{ screenId: entry.id, route: entry.route }} />}
  </>;
  return (
    <div ref={container} className="workspace-screen" hidden={!active}>
      {entry.retainAfterVisit ? <Activity mode={active ? 'visible' : 'hidden'}>{view}</Activity> : view}
    </div>
  );
}

export function Workspace({ user, registry, model }: {
  user: User;
  registry: ModuleRegistry;
  model: WorkspaceModel;
}) {
  const { t, pluginText } = useI18n();
  const [screen, retainedScreens, selectedKey, selectTab, menuCollapsed, toggleMenu, hasUnsavedChanges] = useUnit([
    model.$screen, model.$retainedScreens, model.$settingsTab, model.settingsTabChanged, $menuCollapsed, menuToggled, model.$hasUnsavedChanges,
  ]);
  const changeRoute = useUnit(model.workspaceHashChanged);
  const settings = useMemo(() => ({ tabs: registry.settingsTabs, selectedKey, selectTab }),
    [registry, selectedKey, selectTab]);
  const narrowLayout = useMediaQuery('(max-width: 740px)');
  const main = useRef<HTMLElement>(null);
  const menuLabel = menuCollapsed ? t('workspace.expandMenu') : t('workspace.collapseMenu');
  const MenuIcon = menuCollapsed ? PanelLeftOpen : PanelLeftClose;
  const mainLinks: ReactElement[] = [];
  const footerLinks: ReactElement[] = [];
  const renderedScreens = registry.screens.includes(screen) ? registry.screens : [...registry.screens, screen];

  for (const { id, icon, label, route } of registry.screens) {
    const text = pluginText(label);
    const links = id === 'kuroko.settings.index' || id === 'kuroko.plugins.index' ? footerLinks : mainLinks;
    links.push(
      <Tooltip key={id} label={text} disabled={!menuCollapsed} interactive openDelay={150}
        position={narrowLayout ? 'bottom' : 'right'} events={{ hover: true, focus: true, touch: false }}>
        <a href={route} aria-label={text} aria-current={screen.id === id || screen.navigationParent === id ? 'page' : undefined}>
          <ModuleIcon name={icon ?? 'panels'} size={18} />
          <span className="workspace-nav-label">{text}</span>
        </a>
      </Tooltip>,
    );
  }

  useEffect(() => {
    document.title = t('common.documentTitle', { title: pluginText(screen.title ?? screen.label) });
  }, [screen, t, pluginText]);

  useEffect(() => {
    if (!hasUnsavedChanges) return;
    const confirmUnload = (event: BeforeUnloadEvent) => { if (!isConfirmedReload()) event.preventDefault(); };
    window.addEventListener('beforeunload', confirmUnload);
    return () => window.removeEventListener('beforeunload', confirmUnload);
  }, [hasUnsavedChanges]);

  function focusContent() {
    const heading = main.current?.querySelector<HTMLHeadingElement>('h1:not([hidden] h1, [data-plugin-slot] h1)');
    (heading ?? main.current)?.focus();
  }

  return (
    <ModuleExtensionsProvider registry={registry} hasUnsavedChanges={hasUnsavedChanges}>
      <div className="workspace" data-menu-collapsed={menuCollapsed || undefined}>
        <button type="button" className="skip-link" onClick={focusContent}>{t('workspace.skipContent')}</button>
        <aside className="workspace-sidebar">
          <div className="workspace-sidebar-header">
            <Brand />
            <button type="button" className="icon-button menu-toggle" aria-expanded={!menuCollapsed}
              aria-controls="workspace-menu" aria-label={menuLabel} title={menuLabel}
              onClick={toggleMenu}>
              <MenuIcon size={16} aria-hidden="true" />
            </button>
          </div>
          <nav id="workspace-menu" className="workspace-nav" aria-label={t('workspace.navigation')}>
            <div className="workspace-nav-group">{mainLinks}</div>
            <div className="workspace-nav-group">{footerLinks}</div>
          </nav>
          <Profile user={user} />
          {!menuCollapsed && <UiSlot name="workspace.sidebar" className="workspace-sidebar-slot"
            context={{ screenId: screen.id, route: screen.route }} />}
          <UpdateNotice onRouteChange={changeRoute} inline={narrowLayout ? 'workspace-sidebar-update' : undefined} onDismiss={focusContent} />
        </aside>
        <main className="workspace-content page-container" data-layout={screen.layout} ref={main} tabIndex={-1}>
          <SettingsNavigationProvider value={settings}>
            {renderedScreens.map((entry) => {
              const active = entry.id === screen.id;
              return (active || retainedScreens.has(entry.id)) && <Screen key={entry.id} entry={entry} active={active} />;
            })}
          </SettingsNavigationProvider>
        </main>
      </div>
    </ModuleExtensionsProvider>
  );
}
