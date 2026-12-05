import type { JsonObject } from './llm';
import { isVariableName, isVariableValue } from './variables';

export const agentInputKinds = ['text', 'json', 'persona', 'character', 'characters', 'worldEntry', 'worldEntries'] as const;
export type AgentInputKind = (typeof agentInputKinds)[number];
export type AgentInputDefinition = { name: string; kind: AgentInputKind; description: string; required: boolean };
export const agentInputLimit = 16;
export const agentInputDescriptionLimit = 240;

export function readAgentInputDefinitions(value: unknown): AgentInputDefinition[] | undefined {
  if (!Array.isArray(value) || value.length > agentInputLimit) return;
  const definitions: AgentInputDefinition[] = [];
  const names = new Set<string>();
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const { name, kind, description, required } = item as Record<string, unknown>;
    const inputKind = agentInputKinds.find((known) => known === kind);
    if (!isVariableName(name) || names.has(name) || !inputKind || typeof required !== 'boolean' ||
        typeof description !== 'string' || description.length > agentInputDescriptionLimit || !description.isWellFormed() || !description.trim()) return;
    names.add(name);
    definitions.push({ name, kind: inputKind, description: description.trim(), required });
  }
  return definitions;
}

export function readAgentInputValues(value: unknown): JsonObject | undefined {
  if (!isVariableValue(value) || !value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > agentInputLimit) return;
  return value;
}
