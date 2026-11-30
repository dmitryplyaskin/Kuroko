import { expect, test } from 'bun:test';
import { permitsExternalPlugin } from '@kuroko/contracts/pluginPolicy';
import { readPluginPolicy } from './policy';

test('plugin policy defaults to disabled and only allowlists exact IDs', () => {
  expect(readPluginPolicy({})).toEqual({ mode: 'disabled', allowlist: [] });
  const policy = readPluginPolicy({ KUROKO_EXTERNAL_PLUGINS: 'allowlist', KUROKO_PLUGIN_ALLOWLIST: ' a.one, b-two, a.one ' });
  expect(policy).toEqual({ mode: 'allowlist', allowlist: ['a.one', 'b-two'] });
  expect(permitsExternalPlugin(policy, 'a.one')).toBe(true);
  expect(permitsExternalPlugin(policy, 'a.other')).toBe(false);
  expect(permitsExternalPlugin(readPluginPolicy({ KUROKO_EXTERNAL_PLUGINS: 'allowlist' }), 'a.one')).toBe(false);
  expect(permitsExternalPlugin(readPluginPolicy({ KUROKO_EXTERNAL_PLUGINS: 'enabled' }), 'a.one')).toBe(true);
});

test('invalid plugin policy configuration fails closed', () => {
  expect(() => readPluginPolicy({ KUROKO_EXTERNAL_PLUGINS: 'on' })).toThrow();
  expect(() => readPluginPolicy({ KUROKO_EXTERNAL_PLUGINS: 'allowlist', KUROKO_PLUGIN_ALLOWLIST: 'a.one,,b.two' })).toThrow();
});
