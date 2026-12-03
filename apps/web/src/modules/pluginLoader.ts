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
  const loading = new Map<string, Promise<LoadedPlugin>>();
  const resolved = new Map<string, LoadedPlugin>();
  const disabled = new Set(options.disabledPluginIds ?? []);
  const forced = new Set(options.forceDisabledPluginIds ?? []);
  const timeoutError = new Error('Plugin load timed out');
  let timeout: Promise<never> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let parallel = false;

  async function loadExternal(definition: PluginDefinition) {
    if (timedOut) throw timeoutError;
    timeout ??= new Promise<never>((_, reject) => {
      timer = setTimeout(() => { timedOut = true; reject(timeoutError); }, options.externalLoadTimeoutMs ?? 10_000);
    });
    const pending = Promise.resolve().then(() => definition.load());
    try {
      return await Promise.race([pending, timeout]);
    } catch (error) {
      if (error === timeoutError) {
        const dispose = () => options.disposeExternal?.(definition.id);
        void pending.then(dispose, dispose);
      }
      throw error;
    }
  }

  async function resolve(id: string, ancestors: readonly string[] = []): Promise<LoadedPlugin> {
    if (ancestors.includes(id)) throw new CodedError('plugin_dependency_cycle', { pluginId: id });
    const existing = resolved.get(id);
    if (existing) return existing;
    const pending = loading.get(id);
    if (pending) return pending;
    const definition = byId.get(id);
    if (!definition) throw new CodedError('plugin_dependency_unknown', { pluginId: id });
    const work = resolveDefinition(definition, [...ancestors, id]);
    loading.set(id, work);
    return work;
  }

  async function resolveDefinition(definition: PluginDefinition, ancestors: readonly string[]): Promise<LoadedPlugin> {
    const { id } = definition;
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
    let attemptedLoad = false;
    try {
      const dependencyIds = definition.dependsOn ?? [];
      const dependencies: LoadedPlugin[] = [];
      if (parallel) {
        // Walk each dependency branch before waiting so a cycle cannot hide behind a pending load.
        dependencies.push(...await Promise.all(dependencyIds.map((dependency) => resolve(dependency, ancestors))));
      } else {
        for (const dependency of dependencyIds) dependencies.push(await resolve(dependency, ancestors));
      }
      const unavailableDependencies = dependencies.filter(({ plugin }) => !plugin).map(({ definition: dependency }) => dependency.id);
      const enabled = !forced.has(id) && (definition.required || !disabled.has(id)) && unavailableDependencies.length === 0;
      attemptedLoad = enabled;
      let plugin: LoadedPlugin['plugin'];
      if (enabled) plugin = await (definition.source === 'external' ? loadExternal(definition) : definition.load());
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
    }
  }
  try {
    for (const definition of definitions.filter(({ source }) => source === 'builtin')) await resolve(definition.id);
    parallel = true;
    return await Promise.all(definitions.map(({ id }) => resolve(id)));
  } finally {
    clearTimeout(timer);
  }
}
