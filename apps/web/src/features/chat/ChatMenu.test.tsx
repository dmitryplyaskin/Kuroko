import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MantineProvider } from '@mantine/core';
import { fork } from 'effector';
import { Provider } from 'effector-react';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ChatMenu } from './ChatMenu';

test('closing the chat menu immediately removes the actions above the message toolbar', async () => {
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

  try {
    await act(async () => root.render(<Provider value={fork()}><MantineProvider>
      <ChatMenu hasMessages scrollToStart={noop} scrollToEnd={noop} />
    </MantineProvider></Provider>));
    const trigger = container.querySelector('button');
    assert.ok(trigger);
    await act(async () => trigger.click());
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    assert.ok(document.querySelector('[role="menuitem"][aria-haspopup="dialog"]'));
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
