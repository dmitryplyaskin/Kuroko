import type { AgentInputDefinition } from './agentInputs';
import type { ChatPromptContext, ChatSceneContext } from './chat';
import { readPresetName, type Preset } from './presets';
import type { JsonObject, LlmMessage, LlmTool } from './llm';
import type { RealmStart } from './realms';

export type ActiveChatInstruction = { text: string | null; messages?: LlmMessage[]; openingMessage?: true; replyContext?: ChatPromptContext;
  scenes?: ChatSceneContext[]; pluginTools?: LlmTool[] };
export type InstructionBase = { type: 'base'; id: 'base'; text: string };
export type InstructionBlock = { type: 'block'; id: string; name: string; enabled: boolean; text: string };
export type InstructionGroup = { type: 'group'; id: string; name: string; enabled: boolean; blocks: InstructionBlock[] };
export type InstructionSection = InstructionBase | InstructionBlock | InstructionGroup;
export type InstructionContent = { text: string; sections?: InstructionSection[] };
export type InstructionDraft = InstructionContent & { worldId?: string | null };
export type CreateInstructionPreset = InstructionDraft & { name: string; apply?: boolean };
export type UpdateInstructionPreset = InstructionDraft & { revision: number };
export type InstructionPreset = Preset & UpdateInstructionPreset & { worldTitle?: string };
export type InstructionSettings = { activePresetId: string | null; presets: InstructionPreset[] };
export type InstructionBindingScope = 'default' | 'world' | 'chat';
export type InstructionBindingContext = { realmId?: string; chatId?: string };
export type InstructionBindings = Record<InstructionBindingScope, string | null>;
export type InstructionBindingChange = { scope: InstructionBindingScope; presetId: string | null; expectedPresetId: string | null };
export type ChatInstructionSelection = {
  chatPresetId: string | null;
  active: { scope: InstructionBindingScope; name: string }[];
  choices: Preset[];
};
export type InstructionPreviewRequest = Pick<InstructionDraft, 'text' | 'worldId'> &
  { chatTitle?: string; gmMode?: boolean; agentName?: string; startId?: string;
    agentInputs?: { definitions: AgentInputDefinition[]; values: JsonObject } };
export type InstructionPreview = { text: string };
export type InstructionPreviewWorld = { title: string; starts: Pick<RealmStart, 'id' | 'title'>[] };

export const instructionTextLimit = 16_000;
export const instructionPresetTextLimit = 128_000;
export const instructionPresetRequestByteLimit = 2 * 1024 * 1024;

export function hasTemplateSyntax(text: string): boolean {
  return /\{[{%#]|^[\t ]*@ /m.test(text);
}

export function readInstructionText(value: unknown, limit = instructionTextLimit): string | undefined {
  if (isInstructionText(value, limit)) {
    const text = value.trim();
    if (text) return hasTemplateSyntax(value) ? value : text;
  }
}

function isInstructionText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && value.isWellFormed();
}

export function enabledInstructionBlocks(sections: InstructionSection[]): (InstructionBase | InstructionBlock)[] {
  return sections.flatMap<InstructionBase | InstructionBlock>((section) => {
    if (section.type === 'base') return [section];
    if (!section.enabled) return [];
    return section.type === 'block' ? [section] : section.blocks.filter(({ enabled }) => enabled);
  });
}

export function composeInstruction(sections: InstructionSection[]) {
  return enabledInstructionBlocks(sections).map(({ text }) => text).filter((text) => text.trim()).join('\n\n');
}

export function readInstructionContent({ text: source, sections: input }: { text?: unknown; sections?: unknown }): InstructionContent | undefined {
  if (input === undefined) {
    const text = readInstructionText(source, instructionPresetTextLimit);
    return text ? { text } : undefined;
  }
  if (!Array.isArray(input)) return;
  const ids = new Set<string>();
  const sections: InstructionSection[] = [];

  function readSection(value: unknown, insideGroup = false): InstructionSection | undefined {
    if (!value || typeof value !== 'object') return;
    const { type, id, name: label, enabled, text, blocks } = value as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,120}$/.test(id) || ids.has(id)) return;
    ids.add(id);
    if (type === 'base') {
      if (!insideGroup && id === 'base' && isInstructionText(text, instructionPresetTextLimit)) return { type, id, text };
      return;
    }
    const name = readPresetName(label);
    if (id === 'base' || !name || typeof enabled !== 'boolean') return;
    if (type === 'block' && isInstructionText(text, instructionPresetTextLimit)) return { type, id, name, enabled, text };
    if (type !== 'group' || insideGroup || !Array.isArray(blocks)) return;
    const children: InstructionBlock[] = [];
    for (const child of blocks) {
      const block = readSection(child, true);
      if (block?.type !== 'block') return;
      children.push(block);
    }
    return { type, id, name, enabled, blocks: children };
  }

  for (const value of input) {
    const section = readSection(value);
    if (!section) return;
    sections.push(section);
  }
  if (!sections.some(({ type }) => type === 'base')) return;
  const composed = composeInstruction(sections);
  if (!composed && sections.some((section) => section.type === 'group'
    ? section.blocks.some(({ text }) => text.trim()) : section.text.trim())) return { text: '', sections };
  const text = readInstructionText(composed, instructionPresetTextLimit);
  return text ? { text, sections } : undefined;
}

export function isWorldBinding(value: unknown): value is string | null | undefined {
  return value === undefined || value === null || (typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value));
}
