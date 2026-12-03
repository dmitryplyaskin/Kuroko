import assert from 'node:assert/strict';
import { test } from 'node:test';
import { host, pluginDefinitions } from '../app/host';
import type { PluginDefinition } from './contracts';
import { loadPlugins } from './pluginLoader';
import { createModuleRegistry } from './registry';

function definition(id: string, load: () => void, extra: Partial<PluginDefinition> = {}): PluginDefinition {
  return { id, source: 'builtin', name: 'home.label', description: 'plugins.description', ...extra,
    load: async () => { load(); return { id, source: 'builtin', name: 'home.label', description: 'plugins.description', modules: [] }; } };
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
  const meow = disabled.plugins.find(({ id }) => id === 'example.meow');
  assert.equal(meow?.details, 'plugins.meowDetails');
  assert.deepEqual(meow?.dependencies, ['kuroko.core']);
  assert.equal(disabled.resolveRoute('#chat').screen.id, 'kuroko.chat.index');
  const withoutCore = createModuleRegistry(host, await loadPlugins(pluginDefinitions, { forceDisabledPluginIds: ['kuroko.core'] }));
  assert.equal(withoutCore.resolveRoute('#home').screen.id, 'kuroko.plugins.index');
  assert.deepEqual(withoutCore.settingsTabs, []);
  assert.deepEqual(withoutCore.plugins.find(({ id }) => id === 'example.meow')?.unavailableDependencies, ['kuroko.core']);
});

test('the translation plugin registers chat extensions and exposes settings only in the plugin catalog', async () => {
  const registry = createModuleRegistry(host, await loadPlugins(pluginDefinitions));
  assert.equal(registry.getExtensions('chat.composer.input')[0]?.id, 'kuroko.translation');
  assert.equal(registry.getExtensions('chat.message.presentation')[0]?.id, 'kuroko.translation.presentation');
  assert.equal(registry.hasSettingsTab('translation'), false);
  assert.ok(!registry.settingsTabs.some(({ key }) => key === 'translation'));
  const address = '#plugins/kuroko.translation/settings';
  assert.equal(registry.plugins.find(({ id }) => id === 'kuroko.translation')?.configurationRoute, address);
  assert.equal(registry.plugins.find(({ id }) => id === 'example.meow')?.configurationRoute, undefined);
  const settings = registry.resolveRoute(address);
  assert.equal(settings.screen.navigationParent, 'kuroko.plugins.index');
  assert.deepEqual(settings.pluginSettingsTabs?.map(({ key }) => key), ['translation']);
  assert.ok(!registry.screens.some(({ route }) => route === address));
  const disabled = createModuleRegistry(host, await loadPlugins(pluginDefinitions, { disabledPluginIds: ['kuroko.translation'] }));
  assert.deepEqual(disabled.getExtensions('chat.composer.input'), []);
  assert.deepEqual(disabled.getExtensions('chat.message.presentation'), []);
  assert.equal(disabled.hasSettingsTab('translation'), false);
  assert.equal(disabled.resolveRoute(address).screen.route, '#plugins');
});


test('a disabled server companion or broken optional builtin leaves the core available', async () => {
  const translation = pluginDefinitions.find(({ id }) => id === 'kuroko.translation')!;
  let imports = 0;
  const changed = { ...translation, load: async () => { imports++; throw new Error('Optional plugin import failed'); } };
  const definitions = pluginDefinitions.map((definition) => definition === translation ? changed : definition);
  const blocked = definitions.map((definition) => definition === changed ? { ...changed,
    server: { id: changed.id, source: 'builtin' as const, version: '1.0.0', state: 'disabled' as const } } : definition);
  const blockedRegistry = createModuleRegistry(host, await loadPlugins(blocked));
  assert.equal(imports, 0);
  assert.equal(blockedRegistry.plugins.find(({ id }) => id === changed.id)?.blockedByServer, true);
  const original = console.error;
  console.error = () => undefined;
  try {
    const recovered = createModuleRegistry(host, await loadPlugins(definitions));
    assert.equal(imports, 1);
    assert.ok(recovered.plugins.find(({ id }) => id === changed.id)?.failed);
    assert.equal(recovered.resolveRoute('#chat').screen.id, 'kuroko.chat.index');
  } finally { console.error = original; }
});

test('instance policy prevents importing disallowed external plugins without blocking built-ins', async () => {
  const imports: string[] = [];
  const definitions = [definition('core', () => imports.push('core'), { required: true }),
    definition('external.allowed', () => imports.push('allowed'), { source: 'external', dependsOn: ['core'] }),
    definition('external.blocked', () => imports.push('blocked'), { source: 'external' }),
    definition('builtin.optional', () => imports.push('builtin'))];
  const locked = await loadPlugins(definitions);
  assert.deepEqual(imports, ['core', 'builtin']);
  assert.equal(locked[1]?.blockedByPolicy, true);
  imports.length = 0;
  const selected = await loadPlugins(definitions, { policy: { mode: 'allowlist', allowlist: ['external.allowed'] } });
  assert.deepEqual(imports, ['core', 'builtin', 'allowed']);
  assert.equal(selected[1]?.blockedByPolicy, false);
  assert.equal(selected[2]?.blockedByPolicy, true);
  imports.length = 0;
  const active = await loadPlugins(definitions, { policy: { mode: 'enabled', allowlist: [] }, disabledPluginIds: ['external.allowed'] });
  assert.deepEqual(imports, ['core', 'builtin', 'blocked']);
  assert.equal(active[1]?.blockedByPolicy, false);
  assert.equal(active[1]?.plugin, undefined);
});


test('a broken external plugin does not prevent core and other plugins from loading', async () => {
  const logs = console.error;
  console.error = () => {};
  try {
    const broken: PluginDefinition = { id: 'external.bad', source: 'external', name: 'home.label', description: 'plugins.description',
      load: async () => { throw new Error('broken'); } };
    const healthy = definition('core', () => {}, { required: true });
    const plugins = await loadPlugins([healthy, broken], { policy: { mode: 'enabled', allowlist: [] } });
    assert.equal(plugins[0]?.plugin?.id, 'core');
    assert.equal(plugins[1]?.failed, true);
    assert.equal(plugins[1]?.plugin, undefined);
  } finally { console.error = logs; }
});

test('registration failure makes the dependency unavailable before its dependent is activated', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const imports: string[] = [];
    const dependent = definition('external.dependent', () => imports.push('dependent'), { source: 'external', dependsOn: ['external.bad'] });
    const bad = definition('external.bad', () => imports.push('bad'), { source: 'external' });
    const plugins = await loadPlugins([dependent, ...pluginDefinitions, bad], {
      policy: { mode: 'enabled', allowlist: [] },
      validateExternal: (plugin, resolved) => {
        if (plugin.definition.id === 'external.bad') throw new Error('invalid registration');
        createModuleRegistry(host, [...resolved, plugin]);
      },
    });
    assert.deepEqual(imports, ['bad']);
    assert.equal(plugins.find(({ definition }) => definition.id === 'external.bad')?.failed, true);
    assert.deepEqual(plugins.find(({ definition }) => definition.id === 'external.dependent')?.unavailableDependencies, ['external.bad']);
  } finally { console.error = original; }
});

test('a stalled external plugin times out and cleans up even if it finishes later', async () => {
  const original = console.error;
  console.error = () => {};
  try {
    let finish!: () => void;
    let cleanups = 0;
    const stalled: PluginDefinition = { id: 'external.stalled', source: 'external', name: 'home.label', description: 'plugins.description',
      load: async () => { await new Promise<void>((resolve) => { finish = resolve; }); return { id: 'external.stalled', name: 'home.label', description: 'plugins.description', modules: [] }; } };
    const plugins = await loadPlugins([stalled], { policy: { mode: 'enabled', allowlist: [] }, externalLoadTimeoutMs: 5,
      disposeExternal: () => { cleanups++; } });
    assert.equal(plugins[0]?.failed, true);
    assert.equal(cleanups, 1);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(cleanups, 2);
  } finally { console.error = original; }
});

test('stalled plugins share a deadline while an independent dependency chain still registers', async () => {
  const original = console.error;
  console.error = () => {};
  const stalledIds = ['external.stalled-one', 'external.stalled-two', 'external.stalled-three'];
  const started = new Set<string>();
  const cleaned = new Set<string>();
  const healthyOrder: string[] = [];
  const inFlight = Promise.withResolvers<void>();
  const stalled = stalledIds.map((id): PluginDefinition => ({
    ...definition(id, () => {}, { source: 'external' }),
    async load() {
      started.add(id);
      await inFlight.promise;
      return { id, name: 'home.label', description: 'plugins.description', modules: [] };
    },
  }));
  const healthy = definition('external.healthy', () => healthyOrder.push('load parent'), { source: 'external' });
  const child = definition('external.child', () => {
    assert.deepEqual(started, new Set(stalledIds));
    assert.equal(cleaned.size, 0);
    healthyOrder.push('load child');
  }, { source: 'external', dependsOn: [healthy.id] });
  const blocked = definition('external.blocked', () => assert.fail('A dependent of a stalled plugin must stay unloaded'),
    { source: 'external', dependsOn: [stalledIds[0]!] });
  try {
    const definitions = [...stalled, blocked, child, healthy];
    const plugins = await loadPlugins(definitions, {
      policy: { mode: 'enabled', allowlist: [] }, externalLoadTimeoutMs: 25,
      validateExternal: ({ definition: { id } }) => healthyOrder.push(`register ${id}`),
      disposeExternal: (id) => { cleaned.add(id); },
    });
    assert.deepEqual(plugins.map(({ definition }) => definition.id), definitions.map(({ id }) => id));
    assert.deepEqual(healthyOrder, ['load parent', 'register external.healthy', 'load child', 'register external.child']);
    assert.deepEqual(plugins.filter(({ failed }) => failed).map(({ definition }) => definition.id), stalledIds);
    assert.deepEqual(plugins.find(({ definition }) => definition === blocked)?.unavailableDependencies, [stalledIds[0]]);
    assert.deepEqual(cleaned, new Set(stalledIds));
  } finally {
    inFlight.resolve();
    console.error = original;
  }
});

test('a dependency cycle behind another pending dependency does not hold up independent plugins', async () => {
  const original = console.error;
  console.error = () => {};
  const stalled = Promise.withResolvers<never>();
  const source = 'external' as const;
  const avoid = () => assert.fail('A cyclic plugin must stay unloaded');
  const first = definition('external.first', avoid, { source, dependsOn: ['external.pending', 'external.second'] });
  const second = definition('external.second', avoid, { source, dependsOn: ['external.first'] });
  const pending = { ...definition('external.pending', avoid, { source }), load: () => stalled.promise };
  const independent = definition('external.independent', () => {}, { source });
  try {
    const plugins = await loadPlugins([first, second, pending, independent], { policy: { mode: 'enabled', allowlist: [] }, externalLoadTimeoutMs: 5 });
    assert.deepEqual(plugins.map(({ plugin }) => plugin?.id), [undefined, undefined, undefined, independent.id]);
    assert.deepEqual(plugins[0]?.unavailableDependencies, [pending.id, second.id]);
    assert.equal(plugins[1]?.failed, true);
  } finally { console.error = original; }
});
