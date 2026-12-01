import { describe, expect, test } from 'bun:test';
import { readFrontendPluginPackage } from './frontendPlugin';

const valid = () => ({
  manifest: {
    manifestVersion: 1, apiVersion: 1, id: 'example.test', version: '1.0.0',
    name: { ru: 'Тест', en: 'Test' }, description: { ru: 'Описание', en: 'Description' },
    author: 'Author', capabilities: ['Notifications'],
  },
  code: 'export function activate() { return {}; }',
});

describe('frontend plugin packages', () => {
  test('normalizes optional dependencies', () => {
    expect(readFrontendPluginPackage(valid())?.manifest.dependencies).toEqual([]);
  });

  test('accepts catalog details and a documentation link in an optional manifest field', () => {
    const pkg = valid();
    const details = { ru: 'Первый абзац.\n\nВторой абзац.', en: 'First paragraph.\n\nSecond paragraph.' };
    const documentation = 'https://example.com/docs';
    expect(readFrontendPluginPackage({ ...pkg, manifest: { ...pkg.manifest, details, documentation } })?.manifest)
      .toMatchObject({ details, documentation });
    expect(readFrontendPluginPackage(pkg)?.manifest).not.toHaveProperty('details');
  });

  test('rejects incompatible versions, self-dependencies and malformed text', () => {
    for (const changes of [
      { apiVersion: 2 }, { version: '1.0' }, { dependencies: ['example.test'] },
      { dependencies: ['kuroko.core', 'kuroko.core'] }, { author: '\ud800' },
      { source: 'https://user:secret@example.com/' },
      { documentation: 'javascript:alert(1)' }, { details: { ru: 'Текст\0', en: 'Text' } },
    ]) {
      const pkg = valid();
      expect(readFrontendPluginPackage({ ...pkg, manifest: { ...pkg.manifest, ...changes } })).toBeUndefined();
    }
  });

  test('rejects code exceeding the byte limit', () => {
    expect(readFrontendPluginPackage({ ...valid(), code: 'я'.repeat(1024 * 1024 + 1) })).toBeUndefined();
  });
});
