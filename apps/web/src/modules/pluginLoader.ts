import { CodedError } from '@kuroko/contracts/errors';
import type { LoadedPlugin, PluginDefinition } from './contracts';

export async function loadPlugins(definitions: readonly PluginDefinition[], options: {
  disabledPluginIds?: readonly string[];
  forceDisabledPluginIds?: readonly string[];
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
    visiting.add(id);
    const dependencies: LoadedPlugin[] = [];
    for (const dependency of definition.dependsOn ?? []) dependencies.push(await resolve(dependency));
    const unavailableDependencies = dependencies.filter(({ plugin }) => !plugin).map(({ definition: dependency }) => dependency.id);
    const enabled = !forced.has(id) && (definition.required || !disabled.has(id)) && unavailableDependencies.length === 0;
    const plugin = enabled ? await definition.load() : undefined;
    if (plugin && plugin.id !== id) throw new CodedError('plugin_id_mismatch', { pluginId: id, actualId: plugin.id });
    const result = { definition, plugin, unavailableDependencies };
    visiting.delete(id);
    resolved.set(id, result);
    return result;
  }
  for (const definition of definitions) await resolve(definition.id);
  return definitions.map(({ id }) => resolved.get(id)!);
}
