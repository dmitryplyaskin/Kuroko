import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { createElement, Suspense, act } from 'react';
import { createRoot } from 'react-dom/client';
import { ModuleExtensionsProvider } from './ModuleExtensions';
import { UiSlot } from './UiSlot';
import { corePlugin } from '../core';
import { pluginsModule } from '../features/plugins/module';
import { createModuleRegistry } from './testRegistry';

test('a suspended module renders after loading without a conditional use warning', async () => {
  const window = new Window();
  const globals = { window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true };
  const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(String(args[0])); };
  const pending = Promise.withResolvers<{ default: () => ReturnType<typeof createElement> }>();
  const registry = createModuleRegistry(corePlugin, [{
    id: 'test.lazy', contributions: [{ kind: 'workspace.screen', id: 'test.lazy.view', route: '#lazy', label: 'home.label', order: 1 }],
    views: { 'test.lazy.view': () => pending.promise },
  }]);
  const element = window.document.createElement('div');
  window.document.body.append(element);
  const root = createRoot(element as unknown as HTMLElement);
  try {
    const View = registry.resolveRoute('#lazy').screen.View;
    await act(async () => { root.render(createElement(Suspense, { fallback: 'Loading' }, createElement(View))); });
    assert.equal(element.textContent, 'Loading');
    await act(async () => { pending.resolve({ default: () => createElement('p', null, 'Ready') }); await pending.promise; });
    assert.equal(element.textContent, 'Ready');
    assert.doesNotMatch(errors.join('\n'), /This library called use\(\)/);
  } finally {
    await act(async () => root.unmount());
    console.error = originalError;
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    window.close();
  }
});

test('a UI slot renders contributions in registry order and skips only the broken view', async () => {
  const window = new Window();
  const globals = { window, document: window.document, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true };
  const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const originalError = console.error;
  const diagnostics: unknown[] = [];
  console.error = (...args: unknown[]) => {
    if (args[0] === 'plugin_ui_slot_failed') diagnostics.push(args[1]);
    else originalError(...args);
  };
  const element = window.document.createElement('div');
  window.document.body.append(element);
  const root = createRoot(element as unknown as HTMLElement, { onCaughtError: () => {} });
  const failure = new Error('Broken widget');
  try {
    const registry = createModuleRegistry(corePlugin, [{ id: 'test.widgets', contributions: [
      { kind: 'home.widgets', id: 'test.later', order: 50, View: () => 'Later' },
      { kind: 'home.widgets', id: 'test.broken', order: 20, View: () => { throw failure; } },
      { kind: 'home.widgets', id: 'test.first', order: 10, View: ({ context }) => `First for ${context.latestChatId}` },
    ] }]);
    await act(async () => root.render(
      <ModuleExtensionsProvider registry={registry}>
        <UiSlot name="home.widgets" context={{ latestChatId: 'demo-chat' }} />
        <UiSlot name="workspace.sidebar" context={{ screenId: 'demo', route: '#demo' }} />
      </ModuleExtensionsProvider>,
    ));
    assert.deepEqual(diagnostics, [{ slot: 'home.widgets', id: 'test.broken', error: failure }]);
    assert.equal(element.textContent, 'First for demo-chatLater');
    assert.equal(element.querySelector('[data-plugin-slot="workspace.sidebar"]'), null);
  } finally {
    console.error = originalError;
    await act(async () => root.unmount());
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    await window.happyDOM.close();
  }
});


test('plugin registration exposes metadata and registers its modules', () => {
  const plugin = {
    id: 'test.notes', name: 'home.label', description: 'plugins.description',
    modules: [{
      id: 'test.notes.module',
      contributions: [{ kind: 'workspace.screen', id: 'test.notes.index', route: '#notes', label: 'home.label', order: 1 }],
      views: { 'test.notes.index': async () => ({ default: () => null }) },
    }],
  } as const;
  const registry = createModuleRegistry(corePlugin, [pluginsModule], [plugin]);
  assert.deepEqual(registry.plugins.map(({ id }) => id), ['kuroko.core', 'test.notes']);
  assert.equal(registry.resolveRoute('#notes').screen.moduleId, 'test.notes.module');
  assert.equal(registry.resolveRoute('#plugins').screen.id, 'kuroko.plugins.index');
  assert.throws(() => createModuleRegistry(corePlugin, [], [plugin, plugin]), { code: 'plugin_id_duplicate' });
});


test('disabled plugins do not register contributions and core is protected by default', () => {
  const plugin = {
    id: 'test.plugin', name: 'home.label', description: 'plugins.description',
    modules: [{ id: 'test.plugin.module', contributions: [
      { kind: 'workspace.screen', id: 'test.plugin.view', route: '#extra', label: 'home.label', order: 1 },
    ], views: { 'test.plugin.view': async () => ({ default: () => null }) } }],
  } as const;
  const registry = createModuleRegistry(corePlugin, [pluginsModule], [plugin], { disabledPluginIds: ['test.plugin', 'kuroko.core'] });
  assert.equal(registry.plugins.find(({ id }) => id === 'test.plugin')?.enabled, false);
  assert.equal(registry.plugins.find(({ id }) => id === 'kuroko.core')?.enabled, true);
  assert.equal(registry.resolveRoute('#extra').screen.id, 'kuroko.home.index');
});

test('the host can start without core in the development stress configuration', () => {
  const registry = createModuleRegistry(corePlugin, [pluginsModule], [], { disableBundle: true, fallbackScreen: 'kuroko.plugins.index' });
  assert.equal(registry.plugins[0]?.enabled, false);
  assert.deepEqual(registry.screens.map(({ route }) => route), ['#plugins']);
  assert.deepEqual(registry.settingsTabs, []);
  assert.equal(registry.resolveRoute('#home').screen.route, '#plugins');
  assert.equal(registry.resolveRoute('#settings/connection').screen.route, '#plugins');
});
