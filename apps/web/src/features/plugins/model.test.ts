import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDisabledPlugins } from './model';
import { pluginRemoveRequested } from './model';
import { allSettled, fork, scopeBind } from 'effector';
import { sessionUserReceived } from '../../platform/session/model';
import { isConfirmedReload } from '../../platform/browser/reload';

test('stored disabled plugin IDs tolerate invalid data and remove duplicates', () => {
  assert.deepEqual(parseDisabledPlugins(null), []);
  assert.deepEqual(parseDisabledPlugins('{'), []);
  assert.deepEqual(parseDisabledPlugins('{"id":"x"}'), []);
  assert.deepEqual(parseDisabledPlugins('["one",42,"one","two"]'), ['one', 'two']);
});

test('plugin removal reload does not bypass a draft created while the request was pending', async () => {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const oldFetch = globalThis.fetch;
  let resolveRequest!: (response: Response) => void;
  let reloaded = false;
  globalThis.fetch = (() => new Promise<Response>((resolve) => { resolveRequest = resolve; })) as typeof fetch;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    location: { reload: () => { reloaded = true; assert.equal(isConfirmedReload(), false); } },
  } });
  try {
    const scope = fork();
    await allSettled(sessionUserReceived, { scope, params: { id: 1, username: 'test' } });
    scopeBind(pluginRemoveRequested, { scope })({ id: 'example.test', sha256: 'a'.repeat(64), hasUnsavedChanges: false, confirmMessage: '' });
    resolveRequest(new Response(null, { status: 204 }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(reloaded, true);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
