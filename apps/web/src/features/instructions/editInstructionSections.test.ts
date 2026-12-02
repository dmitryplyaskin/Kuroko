import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readInstructionContent, type InstructionBase, type InstructionGroup } from '@kuroko/contracts/instructions';
import { editInstructionSections } from './editInstructionSections';

const base: InstructionBase = { id: 'base', type: 'base', text: 'Основной текст.' };
const group: InstructionGroup = {
  id: 'style', type: 'group', name: 'Стиль', enabled: false,
  blocks: [
    { id: 'first', type: 'block', name: 'Краткость', enabled: true, text: 'Отвечай кратко.' },
    { id: 'second', type: 'block', name: 'Сводка', enabled: false, text: 'Подведи итог.' },
  ],
};

test('copies an instruction group in place with independent child IDs and preserved settings', () => {
  const sections = editInstructionSections([group, base], { kind: 'copy', id: 'style', copyId: 'style-copy', name: 'Копия стиля' });
  const copy = {
    ...group, id: 'style-copy', name: 'Копия стиля',
    blocks: group.blocks.map((block, index) => ({ ...block, id: `style-copy-${index}` })),
  };
  assert.deepEqual(sections, [group, copy, base]);
  assert.ok(readInstructionContent({ sections }));
  const changed = editInstructionSections(sections, { kind: 'update', id: 'style-copy-0', patch: { text: 'Другой текст.' } });
  assert.equal(changed[0], group);
  assert.equal(group.blocks[0]!.text, 'Отвечай кратко.');
  assert.notEqual(changed[1], sections[1]);
});

test('copies a nested block within its group and represents a copy of the base as a normal block', () => {
  const sections = editInstructionSections([base, group], { kind: 'copy', id: 'second', copyId: 'summary-copy', name: 'Копия сводки' });
  assert.deepEqual(sections, [base, {
    ...group, blocks: [...group.blocks, { ...group.blocks[1], id: 'summary-copy', name: 'Копия сводки' }],
  }]);
  assert.deepEqual(editInstructionSections(sections, { kind: 'copy', id: 'base', copyId: 'base-copy', name: 'Копия основы' }), [
    base, { type: 'block', id: 'base-copy', name: 'Копия основы', text: base.text, enabled: true }, sections[1],
  ]);
});
