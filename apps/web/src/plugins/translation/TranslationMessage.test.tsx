import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultTranslationSettings } from '@kuroko/contracts/translation';
import { allSettled, fork } from 'effector';
import { Provider } from 'effector-react';
import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { sessionUserReceived } from '../../platform/session/model';
import { translationInitialized } from './model';
import { TranslationMessage } from './TranslationMessage';

test('switches between saved player texts without translating them for display', async () => {
  const window = new Window();
  const globals = { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, fetch: globalThis.fetch };
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const settings = defaultTranslationSettings();
  settings.incoming.automatic = true;
  settings.outgoing.automatic = true;
  const requests: string[][] = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith('/settings')) {
      return Response.json({ settings, revision: 1, keys: [], presets: [], libreAvailable: false });
    }
    assert.match(String(input), /\/plugins\/translation\/message$/);
    const { blocks } = JSON.parse(String(init?.body));
    requests.push(blocks);
    return Response.json({ blocks: ['Результат входящего перевода'] });
  };

  const container = window.document.createElement('div');
  window.document.body.append(container);
  const root = createRoot(container as unknown as HTMLElement);
  const original = 'Открываю дверь';
  const gameText = 'I open the door';
  const reply = 'The door creaks';
  try {
    const scope = fork();
    await allSettled(translationInitialized, { scope });
    await allSettled(sessionUserReceived, { scope, params: { id: 1, username: 'player' } });
    await act(async () => {
      root.render(<Provider value={scope}>
        <TranslationMessage chatId="chat" ready active texts={[original]}
          message={{ id: 1, role: 'user', text: original, modelText: gameText, time: 1 }}
          render={(texts, control) => <><p>{texts.join('')}</p><button onClick={control?.run}>{control?.label}</button></>} />
        <TranslationMessage chatId="chat" ready active texts={[reply]}
          message={{ id: 2, role: 'assistant', text: reply, time: 2 }}
          render={(texts) => <p>{texts.join('')}</p>} />
      </Provider>);
    });
    const [playerText, replyText] = container.querySelectorAll('p');
    const toggle = container.querySelector('button')!;
    assert.equal(playerText?.textContent, original);
    assert.equal(replyText?.textContent, 'Результат входящего перевода');
    assert.deepEqual(requests, [[reply]]);

    await act(async () => toggle.click());
    assert.equal(playerText?.textContent, gameText);
    await act(async () => toggle.click());
    assert.equal(playerText?.textContent, original);
    assert.deepEqual(requests, [[reply]]);
  } finally {
    await act(async () => root.unmount());
    await window.happyDOM.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
