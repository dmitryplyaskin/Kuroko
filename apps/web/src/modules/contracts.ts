import type { PluginLocalizedText, InstalledFrontendPlugin } from '@kuroko/contracts/frontendPlugin';
import type { ServerPluginStatus } from '@kuroko/contracts/serverPlugin';
import type { MessageKey } from '../shared/i18n/i18n';
import type { ComponentType } from 'react';
import type { EventCallable, Store } from 'effector';

export type PluginText = MessageKey | PluginLocalizedText;

export type ModuleIconName = 'panels' | 'home' | 'globe' | 'message' | 'history' | 'settings' | 'palette' | 'plug' | 'tools' | 'agents' | 'instructions' | 'personas';

type ViewContribution = {
  id: string;
  label: PluginText;
  order: number;
  icon?: ModuleIconName;
  loadingLabel?: MessageKey;
};

export type WorkspaceScreen = ViewContribution & {
  kind: 'workspace.screen';
  route: `#${string}`;
  title?: PluginText;
  layout?: 'page' | 'viewport';
  retainAfterVisit?: boolean;
  navigationParent?: string;
};

export type SettingsTab = ViewContribution & {
  kind: 'settings.tab';
  key: string;
  pluginOnly?: boolean;
  description?: PluginText;
  settingsLifecycle?: { opened: EventCallable<void>; closed: EventCallable<void> };
};

export type ViewLoader = () => Promise<{ default: ComponentType }>;

export interface ExtensionContributions {}

export type ExtensionKind = keyof ExtensionContributions;

export type ExtensionContribution<K extends ExtensionKind = ExtensionKind> = {
  [Kind in K]: ExtensionContributions[Kind] & { kind: Kind; id: string; order: number };
}[K];

export type WebModule = {
  id: string;
  contributions: readonly (WorkspaceScreen | SettingsTab | ExtensionContribution)[];
  views?: Readonly<Partial<Record<string, ViewLoader>>>;
  initialize?: EventCallable<void>;
  hasUnsavedChanges?: Store<boolean>;
};

export type RouteAlias = { route: `#${string}`; screen: string; settingsTab?: string };

export type WebPlugin = {
  id: string;
  name: PluginText;
  description: PluginText;
  modules: readonly WebModule[];
  routeAliases?: readonly RouteAlias[];
};

export type PluginDefinition = {
  id: string;
  source: 'builtin' | 'external';
  name: PluginText;
  description: PluginText;
  details?: PluginText;
  installed?: InstalledFrontendPlugin;
  server?: ServerPluginStatus;
  serverOnly?: boolean;
  required?: boolean;
  dependsOn?: readonly string[];
  load: () => Promise<WebPlugin>;
};

export type LoadedPlugin = {
  definition: PluginDefinition;
  plugin?: WebPlugin;
  unavailableDependencies: readonly string[];
  blockedByPolicy: boolean;
  failed?: boolean;
  blockedByServer?: boolean;
};

export type HostConfiguration = {
  modules: readonly WebModule[];
  defaultScreens: readonly string[];
  defaultSettingsTabs: readonly string[];
  pluginSettings?: { parentScreen: string; load: (pluginId: string) => ReturnType<ViewLoader> };
};
