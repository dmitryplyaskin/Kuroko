import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sessionRequest } from './request';
import type { ActiveSession } from './model';

test('mutation events include the originating session and only report successful changes', async () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const originalFetch = globalThis.fetch;
  const window = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window });
  const session: ActiveSession = { user: { id: 1, username: 'test' }, signal: new AbortController().signal };
  const events: Array<{ session: ActiveSession; domain: string }> = [];
  window.addEventListener('kuroko:data-changed', (event) => events.push((event as CustomEvent).detail));
  globalThis.fetch = (async () => new Response('{}', { status: 200 })) as typeof fetch;
  try {
    await sessionRequest(session, '/realms/id', { method: 'PUT', body: {} });
    await sessionRequest(session, '/realms');
    await sessionRequest(session, '/settings/connection', { method: 'PUT', body: {} });
    await sessionRequest(session, '/chats/id/token-count', { method: 'POST', body: {} });
    await sessionRequest(session, '/personas/preview', { method: 'POST', body: {} });
    assert.deepEqual(events, [{ session, domain: 'realms' }]);
    globalThis.fetch = (async () => new Response('{"code":"realm_conflict"}', { status: 409 })) as typeof fetch;
    await assert.rejects(sessionRequest(session, '/realms/id', { method: 'PUT', body: {} }));
    assert.equal(events.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
