import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allSettled, fork } from 'effector';
import { defaultTranslationSettings } from '@kuroko/contracts/translation';
import { $activeSession, sessionEndRequested, sessionUserReceived } from '../../platform/session/model';
import { browserStorageChanged } from '../../shared/browser/preferences';
import { $visualTranslationVisibility, translationInitialized, visualTranslationVisibilityChanged } from './model';

test('restores individual translation choices for the current browser account', async () => {
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const oldFetch = globalThis.fetch;
  const stored = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
  } });
  globalThis.fetch = async () => Response.json({ settings: defaultTranslationSettings(), revision: 0 });

  const user = { id: 1, username: 'reader' };
  const first = '["chat",1,100]';
  const second = '["chat",2,110]';
  async function start(account = user) {
    const scope = fork();
    await allSettled(translationInitialized, { scope });
    await allSettled(sessionUserReceived, { scope, params: account });
    return scope;
  }

  try {
    const original = await start();
    const otherTab = await start();
    await allSettled(visualTranslationVisibilityChanged, { scope: original, params: { messageKey: first, visible: true } });
    await allSettled(visualTranslationVisibilityChanged, { scope: otherTab, params: { messageKey: second, visible: false } });
    await allSettled(browserStorageChanged, { scope: original, params: { key: 'kuroko:translation-visibility:1', value: null } });
    assert.deepEqual(original.getState($visualTranslationVisibility), { [first]: true, [second]: false });

    const reloaded = await start();
    assert.deepEqual(reloaded.getState($visualTranslationVisibility), { [first]: true, [second]: false });
    await allSettled(sessionEndRequested, { scope: reloaded, params: { session: reloaded.getState($activeSession)! } });
    assert.deepEqual(reloaded.getState($visualTranslationVisibility), {});
    await allSettled(sessionUserReceived, { scope: reloaded, params: { id: 2, username: 'other' } });
    assert.deepEqual(reloaded.getState($visualTranslationVisibility), {});
  } finally {
    globalThis.fetch = oldFetch;
    if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});
