import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MantineProvider } from '@mantine/core';
import { fork } from 'effector';
import { Provider } from 'effector-react';
import { Window, type HTMLButtonElement as DOMButton } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ChatActionContext } from '@kuroko/plugin-sdk';
import { corePlugin } from '../../core';
import { ModuleExtensionsProvider } from '../../modules/ModuleExtensions';
import { createModuleRegistry } from '../../modules/testRegistry';
import { ChatMenu } from './ChatMenu';

test('the composer menu exposes opt-in plugin actions and immediately removes closed items', async () => {
  const window = new Window();
  const { document } = window;
  const globals = {
    window, document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
    ResizeObserver: window.ResizeObserver, getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const originals = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  const noop = () => {};
  const scope = fork();
  const calls: ChatActionContext[] = [];
  const registry = createModuleRegistry(corePlugin, [{ id: 'fixture.chat', contributions: [{
    kind: 'chat.actions', id: 'fixture.default', order: 10, label: { ru: 'Пункт по умолчанию', en: 'Default item' }, run: noop,
  }, {
    kind: 'chat.actions', id: 'fixture.composer', order: 20, surfaces: ['composer-menu'],
    label: { ru: 'Команда из поля ввода', en: 'Composer command' }, run: (context) => { calls.push(context); },
  }] }]);

  try {
    await act(async () => root.render(<Provider value={scope}><MantineProvider>
      <ModuleExtensionsProvider registry={registry}>
        <ChatMenu chatId="fixture-chat" title="Беседа" hasMessages scrollToStart={noop} scrollToEnd={noop} />
      </ModuleExtensionsProvider>
    </MantineProvider></Provider>));
    const trigger = container.querySelector('button');
    assert.ok(trigger);
    await act(async () => trigger.click());
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.ok(document.querySelector('[role="menuitem"][aria-haspopup="dialog"]'));
    const items = [...document.querySelectorAll<DOMButton>('[role="menuitem"]')];
    assert.ok(!items.some((item) => item.textContent === 'Пункт по умолчанию'));
    const command = items.find((item) => item.textContent === 'Команда из поля ввода');
    assert.ok(command);
    await act(async () => command.click());
    assert.deepEqual(calls, [{ chatId: 'fixture-chat', title: 'Беседа', surface: 'composer-menu' }]);
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    await act(async () => trigger.click());
    await act(async () => trigger.click());
    assert.equal(trigger.getAttribute('aria-expanded'), 'false');
    assert.equal(Boolean(document.querySelector('[role="menuitem"][aria-haspopup="dialog"]')), false);
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
