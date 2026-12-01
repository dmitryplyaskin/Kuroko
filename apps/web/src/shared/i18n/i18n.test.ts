import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allSettled, fork } from 'effector';
import { browserStorageChanged } from '../browser/preferences';
import { $i18n, $languageOptions, localeChanged, localePacksRegistered } from './i18n';

test('selects installed locales, falls back for missing or outdated strings and preserves built-in plugin labels', async () => {
  const scope = fork();
  await allSettled(browserStorageChanged, { scope, params: { key: 'kuroko-locale-v1', value: 'de' } });
  assert.equal(scope.getState($i18n).locale, 'ru');
  await allSettled(localePacksRegistered, { scope, params: [{
    locale: { code: 'de', label: 'Deutsch', direction: 'ltr', fallback: 'en' },
    messages: { 'auth.login': 'Anmelden', 'profile.confirmName': '{username} eingeben', 'common.documentTitle': 'Outdated {name}' },
  }] });
  const german = scope.getState($i18n);
  assert.equal(german.locale, 'de');
  assert.equal(german.t('auth.login'), 'Anmelden');
  assert.equal(german.t('auth.password'), 'Password');
  assert.equal(german.t('profile.confirmName', { username: 'Alex' }), 'Alex eingeben');
  assert.equal(german.t('common.documentTitle', { title: 'Anmelden' }), 'Anmelden · Kuroko');
  assert.equal(german.pluginText({ en: 'Example', ru: 'Пример' }), 'Example');
  assert.equal(german.pluginText('auth.login'), 'Anmelden');
  assert.equal(german.number.format(1.5), '1,5');
  assert.deepEqual(scope.getState($languageOptions).map(({ value }) => value), ['ru', 'en', 'de']);
  assert.equal(fork().getState($i18n).locale, 'ru');

  await allSettled(localePacksRegistered, { scope, params: [] });
  assert.equal(scope.getState($i18n).locale, 'ru');
  await allSettled(localeChanged, { scope, params: 'en' });
  assert.equal(scope.getState($i18n).t('auth.login'), 'Sign in');
});
