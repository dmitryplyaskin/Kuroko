import { pluginsModule, pluginSettingsScreen } from '../features/plugins/module';
import type { HostConfiguration, PluginDefinition } from '../modules/contracts';

export const host: HostConfiguration = {
  modules: [pluginsModule],
  defaultScreens: ['kuroko.home.index', 'kuroko.plugins.index'],
  defaultSettingsTabs: ['appearance'],
  pluginSettings: pluginSettingsScreen,
};

export const pluginDefinitions: readonly PluginDefinition[] = [
  {
    id: 'kuroko.core', source: 'builtin', name: 'plugins.coreName', description: 'plugins.coreDescription', details: 'plugins.coreDetails', required: true,
    load: () => import('../core').then(({ corePlugin }) => corePlugin),
  },
  {
    id: 'kuroko.translation', source: 'builtin', name: 'translation.name', description: 'translation.description', details: 'translation.details',
    dependsOn: ['kuroko.core'],
    load: () => import('../plugins/translation/plugin').then(({ translationPlugin }) => translationPlugin),
  },
  {
    id: 'example.meow', source: 'builtin', name: 'plugins.meowName', description: 'plugins.meowDescription', details: 'plugins.meowDetails',
    dependsOn: ['kuroko.core'],
    load: () => import('../plugins/exampleMeow/plugin').then(({ meowPlugin }) => meowPlugin),
  },
];
