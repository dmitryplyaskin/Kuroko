import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readInstructionContent } from '@kuroko/contracts/instructions';
import { readTransferFile } from '../../shared/browser/transferFile';
import { convertSillyTavernPreset } from './sillyTavernPreset';

const labels = { lorebook: 'Книга знаний', characters: 'Персонажи', persona: 'Персона', scenario: 'Сценарий' };

test('converts the Chat Completion order, deduplicates context markers and preserves the original text', () => {
  const main = 'Основное правило. '.repeat(1_100) + '{{user}}';
  const custom = '  Первая строка.\n\n  Вторая.  ';
  const document = {
    prompts: [
      { identifier: 'main', content: main },
      { identifier: 'extra', name: 'Правила', content: custom, marker: false },
      { identifier: 'worldInfoBefore', marker: true },
      { identifier: 'worldInfoAfter', marker: true },
      { identifier: 'charDescription', marker: true },
      { identifier: 'charPersonality', marker: true },
      { identifier: 'scenario', marker: false },
      { identifier: 'personaDescription', marker: true },
      { identifier: 'chatHistory', content: 'История' },
      { identifier: 'dialogueExamples', content: 'Пример' },
      { identifier: 'unused', content: 'Резерв' },
    ],
    prompt_order: [
      { character_id: 100000, order: [{ identifier: 'main' }] },
      { character_id: 100001, order: [
        { identifier: 'worldInfoBefore', enabled: false },
        { identifier: 'main', enabled: true },
        { identifier: 'charPersonality', enabled: true },
        { identifier: 'extra', enabled: true },
        { identifier: 'dialogueExamples', enabled: true },
        { identifier: 'chatHistory', enabled: true },
        { identifier: 'scenario' },
        { identifier: 'personaDescription' },
        { identifier: 'worldInfoAfter', enabled: true },
        { identifier: 'charDescription', enabled: false },
      ] },
    ],
  };
  const result = convertSillyTavernPreset(document, 'Пресет.json', labels)!;
  assert.equal(result.name, 'Пресет');
  assert.deepEqual(result.sections[1], { type: 'base', id: 'base', text: main });
  assert.deepEqual(result.sections.flatMap((section) => section.type === 'block' ? [[section.name, section.enabled]] : []), [
    ['Книга знаний', true], ['Персонажи', true], ['Правила', true], ['Сценарий', false], ['Персона', true], ['unused', false],
  ]);
  assert.match(readInstructionContent(result)!.text, /world\(\)\.entries/);
  const extra = result.sections.find((section) => section.type === 'block' && section.name === 'Правила');
  assert.equal(extra?.type === 'block' && extra.text, custom);
});

test('preserves inactive main prompts as disabled blocks even when no other prompt is enabled', () => {
  const main = { identifier: 'main', name: 'Original main', content: 'Keep this text for later.' };
  const extra = { identifier: 'extra', content: 'A different rule.' };
  const convert = (order: unknown[]) => convertSillyTavernPreset({
    prompts: [main, extra],
    prompt_order: [
      { character_id: 100000, order: [{ identifier: 'main', enabled: true }] },
      { character_id: 100001, order },
    ],
  }, 'Preset.json', labels)!;

  const onlyExtra = [{ identifier: 'extra', enabled: true }];
  for (const [order, expectedText] of [
    [[{ identifier: 'main', enabled: false }, ...onlyExtra], extra.content],
    [onlyExtra, extra.content],
    [[], ''],
  ] as const) {
    const preset = convert([...order]);
    assert.deepEqual(preset.sections[0], { type: 'base', id: 'base', text: '' });
    const saved = readInstructionContent(preset);
    assert.equal(saved?.text, expectedText);
    assert.ok(saved?.sections?.some((section) => section.type === 'block' &&
      section.name === main.name && !section.enabled && section.text === main.content));
  }
});

test('reads flat SillyTavern prompt exports without replacing the native transfer format', async () => {
  const alternate = (record: Record<string, unknown>) => {
    const preset = convertSillyTavernPreset(record, 'Export.json', labels);
    return preset && [preset];
  };
  const nativeEntry = { name: 'Native', text: 'Original' };
  const native = new File([JSON.stringify({ format: 'kuroko.instructions', version: 1, items: [nativeEntry] })], 'Native.json');
  assert.deepEqual(await readTransferFile(native, 'instructions', alternate), [nativeEntry]);
  const foreign = new File([JSON.stringify({ version: 1, type: 'full', data: {
    prompts: [{ identifier: 'custom', content: 'Extra text' }],
    prompt_order: [{ identifier: 'custom', enabled: true }],
  } })], 'Export.json');
  assert.deepEqual(await readTransferFile(foreign, 'instructions', alternate), [{
    name: 'Export', sections: [
      { type: 'base', id: 'base', text: '' },
      { type: 'block', id: 'sillytavern-1', name: 'custom', enabled: true, text: 'Extra text' },
    ],
  }]);
});
