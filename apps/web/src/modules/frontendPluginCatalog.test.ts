import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFrontendPluginCatalog } from './frontendPluginCatalog';

test('keeps compatible plugins in a catalog with incompatible entries', () => {
  const first = {
    manifest: {
      manifestVersion: 1, apiVersion: 1, id: 'example.first', version: '1.0.0',
      name: { ru: 'Пример', en: 'Example' }, description: { ru: 'Описание', en: 'Description' },
      author: 'Example', capabilities: [], dependencies: [],
    },
    sha256: 'a'.repeat(64),
  };
  const second = {
    ...first, manifest: { ...first.manifest, id: 'example.second', dependencies: ['example.first'] },
    sha256: 'b'.repeat(64), managedByServer: true,
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    const plugins = [first, { ...first, manifest: { ...first.manifest, id: 'example.future', apiVersion: 2 } },
      null, { ...first, sha256: 'bad' }, second];
    assert.deepEqual(readFrontendPluginCatalog({ plugins }), [first, second]);
    assert.throws(() => readFrontendPluginCatalog({ plugins: null }), { code: 'plugin_catalog_invalid' });
  } finally { console.warn = warn; }
});
