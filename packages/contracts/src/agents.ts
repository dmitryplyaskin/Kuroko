import { readAgentInputDefinitions, type AgentInputDefinition } from './agentInputs';
import { instructionTextLimit, isWorldBinding, readInstructionText } from './instructions';
import { isAgentToolSelection, readSubagentName, type AgentToolId } from './tools';

export { agentInputDescriptionLimit, agentInputKinds, agentInputLimit, readAgentInputDefinitions, readAgentInputValues,
  type AgentInputDefinition, type AgentInputKind } from './agentInputs';

export type AgentDraft = { name: string; description: string; instructions: string; tools: AgentToolId[]; worldId?: string | null; inputs?: AgentInputDefinition[] };
export type UpdateAgent = AgentDraft & { revision: number };
export type DeleteAgent = Pick<UpdateAgent, 'revision'>;
export type UpdateAgentAvailability = Pick<UpdateAgent, 'revision'> & { enabled: boolean };
export type SavedAgent = UpdateAgent & UpdateAgentAvailability & { id: string; worldTitle?: string; descriptionIssue?: true };
export type AgentSummary = Pick<SavedAgent, 'id' | 'name' | 'description' | 'inputs'>;
export type AgentField = Exclude<keyof AgentDraft, 'worldId'>;

export const agentDescriptionLimit = 500;
export const agentInstructionsLimit = instructionTextLimit;

export function isAgentId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
}

export function isAgentRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function readText(value: unknown, limit: number) {
  if (typeof value === 'string' && value.length <= limit && value.isWellFormed()) return value.trim() || undefined;
}

export function readAgent(value: unknown): { draft: AgentDraft } | { field: AgentField } {
  const input = value as Partial<Record<keyof AgentDraft, unknown>> | null | undefined;
  const name = readSubagentName(input?.name);
  if (!name) return { field: 'name' };
  const description = readText(input?.description, agentDescriptionLimit);
  if (!description) return { field: 'description' };
  const instructions = readInstructionText(input?.instructions);
  const worldId = input?.worldId;
  if (!instructions || !isWorldBinding(worldId)) return { field: 'instructions' };
  const tools: unknown = input?.tools;
  if (!isAgentToolSelection(tools)) return { field: 'tools' };
  const inputs = readAgentInputDefinitions(input?.inputs);
  if (input?.inputs !== undefined && !inputs) return { field: 'inputs' };
  return { draft: { name, description, instructions, tools, ...(worldId && { worldId }), ...(inputs?.length && { inputs }) } };
}
