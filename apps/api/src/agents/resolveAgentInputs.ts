import type { AgentInputDefinition } from '@kuroko/contracts/agentInputs';
import type { ChatVariableOverride } from '@kuroko/contracts/chat';
import type { JsonObject, JsonValue } from '@kuroko/contracts/llm';
import { isPersonaId, type PersonaForPrompt } from '@kuroko/contracts/personas';
import { readWorldEntryRefs, type WorldEntriesResult } from '@kuroko/contracts/tools';
import type { WorldLookup } from '@kuroko/tool-runtime';
import type { createPromptRenderer } from '../instructions/promptTemplate';
import { PromptTemplateError } from '../instructions/promptTemplate';

export class AgentInputError extends Error {
  constructor(readonly field: string, message: string) { super(message); }
}

type Resolvers = {
  world?: Pick<WorldLookup, 'getEntries'>;
  findPersona: (id: string) => PersonaForPrompt | undefined;
  render: ReturnType<ReturnType<typeof createPromptRenderer>>;
  renderPersona: (persona: PersonaForPrompt) => string;
};

export function renderWorldEntry(entry: WorldEntriesResult['entries'][number], render: Resolvers['render']) {
  const character = entry.ref.source === 'character' ? entry.title : undefined;
  return { ...entry, content: render(entry.content, { character }) };
}

function resolveValue(definition: AgentInputDefinition, value: JsonValue | undefined, resolvers: Resolvers): JsonValue {
  const { name, kind, required } = definition;
  const multiple = kind === 'characters' || kind === 'worldEntries';
  const fail = (reason: string): never => { throw new AgentInputError(name, `Agent input ${JSON.stringify(name)} ${reason}`); };
  if (value === undefined) {
    if (required) return fail('is required.');
    return multiple ? [] : null;
  }
  if (kind === 'json') return value;
  if (kind === 'text') return typeof value === 'string' ? value : fail('must be text.');
  if (kind === 'persona') {
    const persona = isPersonaId(value) && resolvers.findPersona(value);
    if (!persona) return fail('must be the ID of an available persona.');
    return { id: persona.id, name: persona.name, description: resolvers.renderPersona(persona) };
  }

  const character = kind === 'character' || kind === 'characters';
  const values = multiple ? value : [value];
  if (!Array.isArray(values)) return fail('must be an array.');
  if (!values.length && !required) return [];
  const refs = readWorldEntryRefs(values.map((item) => typeof item === 'string'
    ? { entryId: item, ...(character && { source: 'character' }) } : character ? null : item));
  if (!refs) return fail(character ? 'requires valid character IDs.' : 'requires valid world entry references.');
  if (!resolvers.world) return fail('requires a linked world and access to getWorldEntries.');
  const { entries, missing } = resolvers.world.getEntries(refs);
  if (missing.length) return fail(`has missing references: ${JSON.stringify(missing)}.`);
  const rendered = entries.map((entry) => renderWorldEntry(entry, resolvers.render));
  return multiple ? rendered : rendered[0]!;
}

function resolveAgentInputs(definitions: readonly AgentInputDefinition[], values: JsonObject, resolvers: Resolvers): JsonObject {
  const unknown = Object.keys(values).find((key) => !definitions.some(({ name }) => name === key));
  if (unknown !== undefined) throw new AgentInputError(unknown, `Unknown agent input ${JSON.stringify(unknown)}.`);
  return Object.fromEntries(definitions.map((definition) => {
    try {
      const { name } = definition;
      const value = Object.hasOwn(values, name) ? values[name] : undefined;
      return [name, resolveValue(definition, value, resolvers)];
    } catch (error) {
      if (!(error instanceof PromptTemplateError)) throw error;
      throw new AgentInputError(definition.name, `Agent input ${JSON.stringify(definition.name)} contains a template that could not be rendered.`);
    }
  }));
}

export function createAgentInstructionRenderer(renderPrompt: ReturnType<typeof createPromptRenderer>,
  findPersona: (userId: number, id: string) => PersonaForPrompt | undefined,
) {
  return (userId: number, options: {
    name: string; instruction: string; worldId?: string | null; startId?: string; overrides?: ChatVariableOverride[];
    definitions?: AgentInputDefinition[]; values?: JsonObject; world?: Resolvers['world'];
  }) => {
    const { name, instruction, worldId, startId, overrides, definitions = [], values = {}, world } = options;
    const context = { agent: { name }, inputs: {} as JsonObject };
    const render = renderPrompt(userId, context, worldId, startId, undefined, { overrides });
    context.inputs = resolveAgentInputs(definitions, values, {
      world, render, findPersona: (id) => findPersona(userId, id),
      renderPersona: (persona) => renderPrompt(userId, context, worldId, startId, undefined, { overrides, persona })(persona.description),
    });
    return render(instruction).trim();
  };
}
