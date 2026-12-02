import type { InstructionBlock, InstructionSection } from '@kuroko/contracts/instructions';
import { presetNameLimit, readPresetName } from '@kuroko/contracts/presets';

const context = {
  lorebook: [
    '@ if world()',
    '@ for entry in world().entries if entry.source == "lorebook"',
    '{{ entry.title }}',
    '{{ entry.content }}',
    '',
    '@ endfor',
    '@ endif',
  ].join('\n'),
  characters: [
    '@ if world()',
    '@ for entry in world().entries if entry.source == "character"',
    '{{ entry.title }}',
    '{{ entry.content }}',
    '',
    '@ endfor',
    '@ endif',
  ].join('\n'),
  persona: '@ if persona\n{{ persona.name }}\n{{ persona.description }}\n@ endif',
  scenario: '@ if world() and world().scenario\n{{ world().scenario }}\n@ endif',
};

type ContextBlock = keyof typeof context;
export type SillyTavernPresetLabels = Record<ContextBlock, string>;
const contextByIdentifier = new Map<string, ContextBlock>([
  ['worldInfoBefore', 'lorebook'], ['worldInfoAfter', 'lorebook'],
  ['charDescription', 'characters'], ['charPersonality', 'characters'],
  ['personaDescription', 'persona'], ['scenario', 'scenario'],
]);

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function name(value: unknown) {
  if (typeof value !== 'string') return;
  const text = value.replace(/\p{Cc}/gu, ' ').trim().normalize();
  return readPresetName(text.slice(0, presetNameLimit).toWellFormed());
}

function promptOrder(value: unknown[]) {
  const lists = value.flatMap((entry) => {
    const item = record(entry);
    return item && Array.isArray(item.order) ? [{ id: item.character_id, order: item.order }] : [];
  });
  // Chat Completion presets can include a default order alongside the actual global order.
  return lists.find(({ id }) => id === 100001 || id === '100001')?.order ??
    lists.find(({ id }) => id === 100000 || id === '100000')?.order ?? lists[0]?.order ?? (value.length ? value : undefined);
}

function promptIndex(items: unknown[]) {
  const prompts = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    const prompt = record(item);
    const id = prompt?.identifier;
    if (prompt && typeof id === 'string' && id.trim() && !prompts.has(id)) prompts.set(id, prompt);
  }
  return prompts;
}

export function convertSillyTavernPreset(document: Record<string, unknown>, filename: string, labels: SillyTavernPresetLabels) {
  const source = document.version === 1 && (document.type === 'full' || document.type === 'character')
    ? record(document.data) : document;
  if (!source || !Array.isArray(source.prompts) || !Array.isArray(source.prompt_order)) return;
  const prompts = promptIndex(source.prompts);
  const selectedOrder = promptOrder(source.prompt_order);
  const order = promptIndex(selectedOrder ?? []);
  if (!prompts.size && !order.size) return;

  const sections: InstructionSection[] = [];
  const contextBlocks = new Map<ContextBlock, InstructionBlock>();
  for (const id of new Set([...order.keys(), ...prompts.keys()])) {
    if (id === 'chatHistory' || id === 'dialogueExamples') continue;
    const prompt = prompts.get(id);
    const placement = order.get(id);
    const enabled = typeof placement?.enabled === 'boolean' ? placement.enabled
      : (placement !== undefined || selectedOrder === undefined) && prompt?.marker !== false;
    if (id === 'main' && enabled) {
      sections.push({ type: 'base', id: 'base', text: typeof prompt?.content === 'string' ? prompt.content : '' });
      continue;
    }
    const mapped = contextByIdentifier.get(id);
    const blockId = `sillytavern-${sections.length + 1}`;
    if (mapped) {
      const duplicate = contextBlocks.get(mapped);
      if (duplicate) {
        duplicate.enabled ||= enabled;
        continue;
      }
      const block: InstructionBlock = { type: 'block', id: blockId, name: labels[mapped], enabled, text: context[mapped] };
      contextBlocks.set(mapped, block);
      sections.push(block);
    } else if (typeof prompt?.content === 'string') {
      sections.push({ type: 'block', id: blockId, name: name(prompt.name) ?? name(id) ?? blockId, enabled, text: prompt.content });
    }
  }
  if (!sections.some(({ type }) => type === 'base')) sections.unshift({ type: 'base', id: 'base', text: '' });
  return { name: name(filename.replace(/\.json$/i, '')) ?? 'SillyTavern', sections };
}
