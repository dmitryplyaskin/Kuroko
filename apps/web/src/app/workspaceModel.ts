import { combine, createEffect, createEvent, createStore, sample } from 'effector';
import type { ModuleRegistry, RegisteredScreen, RegisteredTab } from '../modules/registry';
import { $activeSession, sessionEnded, sessionStarted } from '../platform/session/model';
import { createBrowserPreference } from '../shared/browser/preferences';

const noSettingsTabs: readonly RegisteredTab[] = [];

function visitScreen(visited: ReadonlySet<string>, screen: RegisteredScreen): ReadonlySet<string> {
  return screen.retainAfterVisit && !visited.has(screen.id) ? new Set([...visited, screen.id]) : visited;
}

export function createWorkspaceModel(registry: ModuleRegistry) {
  const workspaceHashChanged = createEvent<string>();
  const settingsTabChanged = createEvent<string>();
  const routeChanged = workspaceHashChanged.map(registry.resolveRoute);
  const $route = createStore(registry.resolveRoute('')).on(routeChanged, (_, route) => route);
  const $screen = $route.map(({ screen }) => screen);
  const workspaceOpened = sample({ clock: sessionStarted, source: $route });

  const $openSettingsTabs = combine($activeSession, $route, (session, route) => session
    ? route.pluginSettingsTabs ?? (route.screen.route === '#settings' ? registry.settingsTabs : noSettingsTabs) : noSettingsTabs);
  const preloadTabsFx = createEffect((tabs: readonly RegisteredTab[]) => Promise.allSettled(tabs.map(({ preload, resetFailedLoad }) => {
    resetFailedLoad();
    return preload();
  })));
  sample({ clock: $openSettingsTabs.updates, filter: (tabs) => tabs.length > 0, target: preloadTabsFx });
  const registeredTabs = new Set([...registry.settingsTabs, ...registry.plugins.flatMap(({ settingsTabs }) => settingsTabs)]);
  for (const tab of registeredTabs) {
    if (!tab.settingsLifecycle) continue;
    const visibilityChanged = $openSettingsTabs.map((tabs) => tabs.includes(tab)).updates;
    sample({ clock: visibilityChanged, filter: (open) => open, fn: () => undefined, target: tab.settingsLifecycle.opened });
    sample({ clock: visibilityChanged, filter: (open) => !open, fn: () => undefined, target: tab.settingsLifecycle.closed });
  }

  const $retainedScreens = createStore<ReadonlySet<string>>(new Set())
    .on(workspaceOpened, (_, { screen }) => visitScreen(new Set(), screen))
    .on(routeChanged, (visited, { screen }) => visitScreen(visited, screen))
    .reset(sessionEnded);

  const $settingsTab = createStore(registry.defaultSettingsTab)
    .on(workspaceOpened, (_, route) => route.settingsTab ?? registry.defaultSettingsTab)
    .on(routeChanged, (key, route) => route.settingsTab ?? key)
    .on(settingsTabChanged, (key, next) => registry.hasSettingsTab(next) ? next : key)
    .reset(sessionEnded);

  const $hasUnsavedChanges = combine(registry.unsavedChanges, (changes) => changes.some(Boolean));

  return { workspaceHashChanged, settingsTabChanged, $screen, $retainedScreens, $settingsTab, $hasUnsavedChanges };
}

export type WorkspaceModel = ReturnType<typeof createWorkspaceModel>;

export const menuToggled = createEvent();
const menu = createBrowserPreference('kuroko-menu-collapsed', false, (value) => value === 'true', String);
export const $menuCollapsed = menu.$value;
sample({ clock: menuToggled, source: $menuCollapsed, fn: (collapsed) => !collapsed, target: menu.changed });
