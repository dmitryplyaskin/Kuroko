import type { PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { CodedError } from '@kuroko/contracts/errors';
import { createElement, use, type ComponentType } from 'react';
import { scopeBind, type Scope } from 'effector';
import type { ExtensionContribution, ExtensionKind, HostConfiguration, LoadedPlugin, SettingsTab, ViewLoader, WebModule, WorkspaceScreen } from './contracts';

type RegisteredView<T> = Readonly<T & {
  moduleId: string;
  View: ComponentType;
  preload: ViewLoader;
  resetFailedLoad: () => void;
}>;

export type RegisteredScreen = RegisteredView<WorkspaceScreen>;
export type RegisteredTab = RegisteredView<SettingsTab>;

type WorkspaceRoute = Readonly<{ screen: RegisteredScreen; settingsTab?: string; pluginSettingsTabs?: readonly RegisteredTab[] }>;

function addUnique<T>(entries: Map<string, T>, key: string, entry: T, kind: string) {
  if (entries.has(key)) throw new CodedError('module_key_duplicate', { kind, key });
  entries.set(key, entry);
}

function displayOrder(a: { id: string; order: number }, b: { id: string; order: number }) {
  return a.order - b.order || a.id.localeCompare(b.id, 'en');
}

function createRetryableView(load: ViewLoader) {
  type ViewModule = Awaited<ReturnType<ViewLoader>>;
  type TrackedLoad = Promise<ViewModule> & { status: 'pending' | 'fulfilled' | 'rejected'; value?: ViewModule; reason?: unknown };
  let loading: TrackedLoad | undefined;
  let failed = false;
  const preload = () => {
    if (loading) return loading;
    const pending = Promise.resolve().then(load).then((view) => {
      pending.status = 'fulfilled';
      pending.value = view;
      return view;
    }, (error: unknown) => {
      failed = true;
      pending.status = 'rejected';
      pending.reason = error;
      throw error;
    }) as TrackedLoad;
    pending.status = 'pending';
    loading = pending;
    return pending;
  };
  function resetFailedLoad() {
    if (!failed) return;
    failed = false;
    loading = undefined;
  }
  function View() {
    const { default: Component } = use(preload() as Promise<ViewModule>);
    return createElement(Component);
  }
  return { View, preload, resetFailedLoad };
}

export function createModuleRegistry(host: HostConfiguration, plugins: readonly LoadedPlugin[], policy: PluginPolicy = { mode: 'disabled', allowlist: [] }) {
  const moduleIds = new Set<string>();
  const contributionIds = new Set<string>();
  const screens = new Map<string, RegisteredScreen>();
  const tabs = new Map<string, RegisteredTab>();
  const routes = new Map<string, WorkspaceRoute>();
  const extensions = new Map<ExtensionKind, ExtensionContribution[]>();
  const initializers: NonNullable<WebModule['initialize']>[] = [];
  const unsavedChanges: NonNullable<WebModule['hasUnsavedChanges']>[] = [];

  for (const module of [...host.modules, ...plugins.flatMap(({ plugin }) => plugin?.modules ?? [])]) {
    if (moduleIds.has(module.id)) throw new CodedError('module_id_duplicate', { moduleId: module.id });
    moduleIds.add(module.id);
    if (module.initialize) initializers.push(module.initialize);
    if (module.hasUnsavedChanges) unsavedChanges.push(module.hasUnsavedChanges);

    for (const contribution of module.contributions) {
      const { id } = contribution;
      if (contributionIds.has(id)) throw new CodedError('contribution_id_duplicate', { id });
      contributionIds.add(id);

      if (contribution.kind !== 'workspace.screen' && contribution.kind !== 'settings.tab') {
        const entries = extensions.get(contribution.kind);
        if (entries) entries.push(contribution);
        else extensions.set(contribution.kind, [contribution]);
        continue;
      }

      const load = module.views && Object.hasOwn(module.views, id) ? module.views[id] : undefined;
      if (!load) throw new CodedError('module_view_loader_missing', { id, moduleId: module.id });
      const view = createRetryableView(load);
      if (contribution.kind === 'workspace.screen') {
        const screen = { ...contribution, moduleId: module.id, ...view };
        screens.set(id, screen);
        addUnique(routes, screen.route, { screen }, 'workspace_route');
      } else {
        addUnique(tabs, contribution.key, { ...contribution, moduleId: module.id, ...view }, 'settings_tab_key');
      }
    }
  }

  const defaultScreen = host.defaultScreens.map((id) => screens.get(id)).find((screen) => screen !== undefined);
  if (!defaultScreen) throw new CodedError('default_screen_unknown', { screens: host.defaultScreens });
  function hasSettingsTab(key: string) {
    const tab = tabs.get(key);
    return tab !== undefined && !tab.pluginOnly;
  }
  const defaultSettingsTab = host.defaultSettingsTabs.find(hasSettingsTab) ?? '';

  for (const { plugin } of plugins) {
    for (const alias of plugin?.routeAliases ?? []) {
      const screen = screens.get(alias.screen);
      if (!screen) throw new CodedError('route_screen_unknown', { route: alias.route, screen: alias.screen });
      if (alias.settingsTab !== undefined && !hasSettingsTab(alias.settingsTab)) {
        throw new CodedError('route_settings_tab_unknown', { route: alias.route, tab: alias.settingsTab });
      }
      addUnique(routes, alias.route, { screen, settingsTab: alias.settingsTab }, 'workspace_route');
    }
  }

  const defaultRoute: WorkspaceRoute = { screen: defaultScreen };
  const orderedScreens: readonly RegisteredScreen[] = [...screens.values()].sort(displayOrder);
  const orderedTabs: readonly RegisteredTab[] = [...tabs.values()].sort(displayOrder);
  const pluginSettings = host.pluginSettings;
  const pluginCatalog = pluginSettings && screens.get(pluginSettings.parentScreen);
  const registeredPlugins = plugins.map(({ definition, plugin, unavailableDependencies, blockedByPolicy, blockedByServer, failed }) => {
    const ownSettings = new Set(plugin?.modules.flatMap(({ contributions }) =>
      contributions.flatMap((entry) => entry.kind === 'settings.tab' ? [entry.key] : [])));
    const settingsTabs = orderedTabs.filter(({ key }) => ownSettings.has(key));
    let configurationRoute: WorkspaceScreen['route'] | undefined;
    if (pluginCatalog && pluginSettings && settingsTabs.length) {
      configurationRoute = `#plugins/${encodeURIComponent(definition.id)}/settings`;
      const screen: RegisteredScreen = {
        kind: 'workspace.screen', id: configurationRoute, moduleId: pluginCatalog.moduleId, label: definition.name,
        route: configurationRoute, navigationParent: pluginCatalog.id, order: pluginCatalog.order,
        ...createRetryableView(() => pluginSettings.load(definition.id)),
      };
      addUnique(routes, configurationRoute, { screen, pluginSettingsTabs: settingsTabs }, 'workspace_route');
    }
    return { id: definition.id, name: definition.name, description: definition.description, details: definition.details,
      source: definition.source, installed: definition.installed, failed: failed === true, dependencies: definition.dependsOn ?? [],
      enabled: plugin !== undefined || (definition.serverOnly === true && definition.server?.state === 'active'), required: definition.required === true,
      unavailableDependencies, blockedByPolicy, blockedByServer, server: definition.server, serverOnly: definition.serverOnly,
      configurationRoute, settingsTabs };
  });
  for (const entries of extensions.values()) entries.sort(displayOrder);
  return {
    policy,
    plugins: registeredPlugins,
    screens: orderedScreens,
    settingsTabs: orderedTabs.filter(({ pluginOnly }) => !pluginOnly),
    defaultSettingsTab,
    unsavedChanges,
    resolveRoute: (hash: string): WorkspaceRoute => routes.get(hash) ?? (pluginCatalog && /^#plugins\/[^/]+\/settings$/.test(hash)
      ? { screen: pluginCatalog } : defaultRoute),
    hasSettingsTab,
    initialize: (scope: Scope) => {
      for (const initialize of initializers) scopeBind(initialize, { scope })();
    },
    // Contributions are grouped by their discriminant during registration.
    getExtensions: <K extends ExtensionKind>(kind: K): readonly ExtensionContribution<K>[] =>
      (extensions.get(kind) ?? []) as unknown as readonly ExtensionContribution<K>[],
  };
}

export type ModuleRegistry = ReturnType<typeof createModuleRegistry>;
