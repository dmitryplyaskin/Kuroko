import assert from 'node:assert/strict';
import { test } from 'node:test';
import { host, pluginDefinitions } from '../app/host';
import type { PluginDefinition } from './contracts';
import { loadPlugins } from './pluginLoader';
import { createModuleRegistry } from './registry';

function definition(id: string, load: () => void, extra: Partial<PluginDefinition> = {}): PluginDefinition {
  return { id, name: 'home.label', description: 'plugins.description', ...extra,
    load: async () => { load(); return { id, name: 'home.label', description: 'plugins.description', modules: [] }; } };
}

test('disabled plugin code is never imported, required plugins stay enabled, and dependencies follow their state', async () => {
  const imports: string[] = [];
  const definitions = [definition('core', () => imports.push('core'), { required: true }),
    definition('copy', () => imports.push('copy'), { dependsOn: ['core'] })];
  const disabled = await loadPlugins(definitions, { disabledPluginIds: ['core', 'copy'] });
  assert.deepEqual(imports, ['core']);
  assert.equal(disabled[0]?.plugin?.id, 'core');
  assert.equal(disabled[1]?.plugin, undefined);
  imports.length = 0;
  const withoutCore = await loadPlugins(definitions, { forceDisabledPluginIds: ['core'] });
  assert.deepEqual(imports, []);
  assert.deepEqual(withoutCore[1]?.unavailableDependencies, ['core']);
});

test('rejects missing, cyclic and duplicate plugin definitions before loading them', async () => {
  const noop = () => {};
  await assert.rejects(loadPlugins([definition('a', noop, { dependsOn: ['missing'] })]), { code: 'plugin_dependency_unknown' });
  await assert.rejects(loadPlugins([definition('a', noop, { dependsOn: ['b'] }), definition('b', noop, { dependsOn: ['a'] })]), { code: 'plugin_dependency_cycle' });
  await assert.rejects(loadPlugins([definition('a', noop), definition('a', noop)]), { code: 'plugin_id_duplicate' });
});

test('the example plugin toggles independently while copy stays in core', async () => {
  const enabled = createModuleRegistry(host, await loadPlugins(pluginDefinitions));
  const enabledActions = enabled.getExtensions('chat.message.actions');
  assert.ok(enabledActions.some(({ id }) => id === 'kuroko.copy-message-text.copy'));
  assert.ok(enabledActions.some(({ id }) => id === 'example.meow.action'));
  const disabled = createModuleRegistry(host, await loadPlugins(pluginDefinitions, { disabledPluginIds: ['example.meow', 'kuroko.copy-message-text'] }));
  const disabledActions = disabled.getExtensions('chat.message.actions');
  assert.ok(disabledActions.some(({ id }) => id === 'kuroko.copy-message-text.copy'));
  assert.ok(!disabledActions.some(({ id }) => id === 'example.meow.action'));
  assert.equal(disabled.plugins[1]?.details, 'plugins.meowDetails');
  assert.deepEqual(disabled.plugins[1]?.dependencies, ['kuroko.core']);
  assert.equal(disabled.resolveRoute('#chat').screen.id, 'kuroko.chat.index');
  const withoutCore = createModuleRegistry(host, await loadPlugins(pluginDefinitions, { forceDisabledPluginIds: ['kuroko.core'] }));
  assert.equal(withoutCore.resolveRoute('#home').screen.id, 'kuroko.plugins.index');
  assert.deepEqual(withoutCore.settingsTabs, []);
  assert.deepEqual(withoutCore.plugins[1]?.unavailableDependencies, ['kuroko.core']);
});
