import type { ChatVariable, ChatVariableOverride } from '@kuroko/contracts/chat';
import type { PersonaForPrompt } from '@kuroko/contracts/personas';
import { acceptsVariableValue, variableFormat, type Variable } from '@kuroko/contracts/variables';

export function resolveVariables(
  world: { id: string; variables?: Variable[] } | undefined,
  persona: PersonaForPrompt | undefined,
  overrides: readonly ChatVariableOverride[],
): ChatVariable[] {
  const worldVariables = new Map(world?.variables?.map((variable) => [variable.name, variable]));
  const personaVariables = new Map(persona?.variables.map((variable) => [variable.name, variable]));
  const changes = new Map(overrides.map((change) => [`${change.owner}:${change.name}`, change]));
  return [...new Set([...personaVariables.keys(), ...worldVariables.keys()])].map((name) => {
    const personal = personaVariables.get(name);
    const setting = worldVariables.get(name);
    const definition = personal ?? setting!;
    const owner = personal ? `persona:${persona!.id}` : `world:${world!.id}`;
    const saved = changes.get(`${owner}:${name}`);
    const source = setting ?? definition;
    const conflict = setting && personal && (
      !acceptsVariableValue(personal, setting.value) ||
      (variableFormat(personal) === 'json') !== (variableFormat(setting) === 'json')
    );
    const current = !setting?.fixed && !conflict && saved && acceptsVariableValue(definition, saved.value) ? saved : undefined;
    return {
      definition, owner, value: current ? current.value : source.value,
      source: current ? 'chat' : setting ? 'world' : 'persona',
      ...(setting?.fixed && { fixed: true }), ...(conflict && { conflict: true }), ...(saved && { overridden: true }),
    };
  });
}
