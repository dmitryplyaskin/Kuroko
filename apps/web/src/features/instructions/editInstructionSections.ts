import type { InstructionBlock, InstructionGroup, InstructionSection } from '@kuroko/contracts/instructions';

export type SectionDestination = { groupId?: string; index: number };
export type InstructionSectionEdit =
  | { kind: 'add'; section: InstructionBlock | InstructionGroup; groupId?: string }
  | { kind: 'update'; id: string; patch: { name?: string; text?: string; enabled?: boolean } }
  | { kind: 'copy'; id: string; copyId: string; name: string }
  | { kind: 'move'; id: string; destination: SectionDestination }
  | { kind: 'remove'; id: string };

function editSection<T extends InstructionSection>(section: T,
  { name, text, enabled }: Extract<InstructionSectionEdit, { kind: 'update' }>['patch']): T {
  return {
    ...section,
    ...(section.type !== 'group' && text !== undefined && { text }),
    ...(section.type !== 'base' && name !== undefined && { name }),
    ...(section.type !== 'base' && enabled !== undefined && { enabled }),
  };
}

function findGroup(sections: InstructionSection[], id: string) {
  return sections.find((section): section is InstructionGroup => section.type === 'group' && section.id === id);
}

function insert<T>(items: T[], item: T, index: number): T[] {
  return [...items.slice(0, index), item, ...items.slice(index)];
}

export function editInstructionSections(sections: InstructionSection[], edit: InstructionSectionEdit): InstructionSection[] {
  if (edit.kind === 'add') {
    if (!edit.groupId) return [...sections, edit.section];
    const group = findGroup(sections, edit.groupId);
    const block = edit.section;
    return group && block.type === 'block' ? sections.map((section) =>
      section === group ? { ...group, blocks: [...group.blocks, block] } : section) : sections;
  }
  if (edit.kind === 'update') return sections.map((section) => {
    if (section.id === edit.id) return editSection(section, edit.patch);
    if (section.type !== 'group' || !section.blocks.some(({ id }) => id === edit.id)) return section;
    return { ...section, blocks: section.blocks.map((block) => block.id === edit.id ? editSection(block, edit.patch) : block) };
  });
  if (edit.kind === 'remove') return sections.flatMap((section): InstructionSection[] => {
    if (section.type === 'base') return [section];
    if (section.id === edit.id) return section.type === 'group' ? section.blocks : [];
    if (section.type !== 'group') return [section];
    return [{ ...section, blocks: section.blocks.filter(({ id }) => id !== edit.id) }];
  });

  const source = sections.find((section): section is InstructionGroup =>
    section.type === 'group' && section.blocks.some(({ id }) => id === edit.id));
  const from = (source?.blocks ?? sections).findIndex(({ id }) => id === edit.id);
  const item = (source?.blocks ?? sections)[from];
  if (!item) return sections;
  if (edit.kind === 'copy') {
    const { copyId: id, name } = edit;
    if (item.type === 'group') return insert(sections, {
      ...item, id, name, blocks: item.blocks.map((block, index) => ({ ...block, id: `${id}-${index}` })),
    }, from + 1);
    const copy: InstructionBlock = { type: 'block', id, name, text: item.text, enabled: item.type === 'base' || item.enabled };
    return source ? sections.map((section) =>
      section === source ? { ...source, blocks: insert(source.blocks, copy, from + 1) } : section)
      : insert(sections, copy, from + 1);
  }

  const { groupId, index } = edit.destination;
  const destination = groupId ? findGroup(sections, groupId) : undefined;
  if (groupId && (!destination || item.type !== 'block')) return sections;
  const position = source === destination && from < index ? index - 1 : index;
  if (source === destination && from === position) return sections;

  const root = sections.filter((section) => section !== item).map((section) => {
    if (section.type !== 'group' || (section !== source && section !== destination)) return section;
    const remaining = section.blocks.filter((block) => block !== item);
    return { ...section, blocks: section === destination && item.type === 'block' ? insert(remaining, item, position) : remaining };
  });
  return destination ? root : insert(root, item, position);
}
