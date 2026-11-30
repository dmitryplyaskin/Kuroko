import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { createElement, Suspense, act } from 'react';
import { createRoot } from 'react-dom/client';
import { corePlugin } from '../core';
import { createModuleRegistry } from './registry';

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
