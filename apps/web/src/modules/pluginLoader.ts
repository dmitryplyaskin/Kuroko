import { permitsExternalPlugin, type PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { CodedError } from '@kuroko/contracts/errors';
import type { LoadedPlugin, PluginDefinition } from './contracts';

export async function loadPlugins(definitions: readonly PluginDefinition[], options: {
  disabledPluginIds?: readonly string[];
  forceDisabledPluginIds?: readonly string[];
  policy?: PluginPolicy;
  externalLoadTimeoutMs?: number;
  validateExternal?: (plugin: LoadedPlugin, resolved: readonly LoadedPlugin[]) => void;
  disposeExternal?: (id: string) => void;
} = {}): Promise<LoadedPlugin[]> {
  const byId = new Map<string, PluginDefinition>();
  for (const definition of definitions) {
    if (byId.has(definition.id)) throw new CodedError('plugin_id_duplicate', { pluginId: definition.id });
    byId.set(definition.id, definition);
  }
  const visiting = new Set<string>();
  const resolved = new Map<string, LoadedPlugin>();
  const disabled = new Set(options.disabledPluginIds ?? []);
  const forced = new Set(options.forceDisabledPluginIds ?? []);
  async function resolve(id: string): Promise<LoadedPlugin> {
    const existing = resolved.get(id);
    if (existing) return existing;
    const definition = byId.get(id);
    if (!definition) throw new CodedError('plugin_dependency_unknown', { pluginId: id });
    if (visiting.has(id)) throw new CodedError('plugin_dependency_cycle', { pluginId: id });
    const blockedByPolicy = definition.source === 'external' && !definition.serverOnly &&
      !permitsExternalPlugin(options.policy ?? { mode: 'disabled', allowlist: [] }, id);
    if (blockedByPolicy) {
      const result = { definition, plugin: undefined, unavailableDependencies: [], blockedByPolicy: true };
      resolved.set(id, result);
      return result;
    }
    if (definition.server && (definition.server.state !== 'active' || definition.serverOnly)) {
      const result = { definition, plugin: undefined, unavailableDependencies: [], blockedByPolicy: false,
        blockedByServer: definition.server.state !== 'active' };
      resolved.set(id, result);
      return result;
    }
    visiting.add(id);
    let attemptedLoad = false;
    try {
      const dependencies: LoadedPlugin[] = [];
      for (const dependency of definition.dependsOn ?? []) dependencies.push(await resolve(dependency));
      const unavailableDependencies = dependencies.filter(({ plugin }) => !plugin).map(({ definition: dependency }) => dependency.id);
      const enabled = !forced.has(id) && (definition.required || !disabled.has(id)) && unavailableDependencies.length === 0;
      attemptedLoad = enabled;
      let plugin: LoadedPlugin['plugin'];
      if (enabled && definition.source === 'external') {
        let timedOut = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const loading = definition.load();
        try {
          plugin = await Promise.race([loading, new Promise<never>((_, reject) => {
            timer = setTimeout(() => { timedOut = true; reject(new Error('Plugin load timed out')); }, options.externalLoadTimeoutMs ?? 10_000);
          })]);
        } finally {
          clearTimeout(timer);
          if (timedOut) void loading.then(() => options.disposeExternal?.(id), () => options.disposeExternal?.(id));
        }
      } else if (enabled) plugin = await definition.load();
      if (plugin && plugin.id !== id) throw new CodedError('plugin_id_mismatch', { pluginId: id, actualId: plugin.id });
      const result = { definition, plugin, unavailableDependencies, blockedByPolicy };
      if (plugin && !definition.required) options.validateExternal?.(result, [...resolved.values()]);
      resolved.set(id, result);
      return result;
    } catch (error) {
      if (definition.source !== 'external' && (definition.required || !attemptedLoad)) throw error;
      if (definition.source === 'external') options.disposeExternal?.(id);
      console.error('Plugin failed to load', id, error);
      const result = { definition, plugin: undefined, unavailableDependencies: [], blockedByPolicy: false, failed: true };
      resolved.set(id, result);
      return result;
    } finally {
      visiting.delete(id);
    }
  }
  for (const definition of definitions.filter(({ source }) => source === 'builtin')) await resolve(definition.id);
  for (const definition of definitions) await resolve(definition.id);
  return definitions.map(({ id }) => resolved.get(id)!);
}
