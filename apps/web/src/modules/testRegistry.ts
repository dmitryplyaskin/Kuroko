import { CodedError } from '@kuroko/contracts/errors';
import type { LoadedPlugin, WebModule, WebPlugin } from './contracts';
import { createModuleRegistry as createRegistry } from './registry';

// Adapter for tests that exercise module registration without asynchronous loading.
export function createModuleRegistry(bundle: WebPlugin, modules: readonly WebModule[] = [], extra: readonly WebPlugin[] = [], options: {
  disabledPluginIds?: readonly string[]; disableBundle?: boolean; fallbackScreen?: string;
} = {}) {
  const seen = new Set<string>();
  const plugins: LoadedPlugin[] = [bundle, ...extra].map((plugin, index) => {
    if (seen.has(plugin.id)) throw new CodedError('plugin_id_duplicate', { pluginId: plugin.id });
    seen.add(plugin.id);
    const required = index === 0;
    const enabled = required ? !options.disableBundle : !options.disabledPluginIds?.includes(plugin.id);
    const definition = { source: 'builtin' as const, id: plugin.id, name: plugin.name, description: plugin.description, required, load: async () => plugin };
    return { definition, plugin: enabled ? plugin : undefined, unavailableDependencies: [], blockedByPolicy: false };
  });
  return createRegistry({ modules, defaultScreens: options.disableBundle ? [options.fallbackScreen ?? ''] : ['kuroko.home.index'],
    defaultSettingsTabs: ['appearance'] }, plugins);
}
