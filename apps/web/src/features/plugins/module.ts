import { createElement } from 'react';
import type { HostConfiguration, WebModule } from '../../modules/contracts';

const catalogId = 'kuroko.plugins.index';

export const pluginsModule = {
  id: 'kuroko.plugins',
  contributions: [{
    kind: 'workspace.screen', id: catalogId, route: '#plugins',
    label: 'plugins.label', icon: 'plug', order: 90, loadingLabel: 'plugins.loading',
  }],
  views: { [catalogId]: () => import('./Plugins') },
} satisfies WebModule;

export const pluginSettingsScreen = {
  parentScreen: catalogId,
  load: (id) => import('./PluginSettings').then(({ PluginSettings }) => ({ default: () => createElement(PluginSettings, { id }) })),
} satisfies NonNullable<HostConfiguration['pluginSettings']>;
