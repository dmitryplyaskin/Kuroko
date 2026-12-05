import { readAgentInputValues } from '@kuroko/contracts/agentInputs';
import { isAgentId } from '@kuroko/contracts/agents';
import type { ChatToolCall } from '@kuroko/contracts/chat';
import type { JsonObject, JsonValue, LlmMessage, LlmTool, LlmToolCall } from '@kuroko/contracts/llm';
import { delegatedTaskLimit, isToolId, isWorldLookupToolId, readDelegatedTask, readScratchpadText, readSubagentName, readWorldEntryRefs, scratchpadTextLimit, scratchpadToolId, subagentNameLimit, toolIds, worldEntryRefLimit, type ToolId } from '@kuroko/contracts/tools';
import { getRollDetails, rollDetailsDeclaration } from './getRollDetails';
import { resolveCheck, resolveCheckDeclaration } from './resolveCheck';
import { rollDice, rollDiceDeclaration } from './rollDice';
import type { RunSubagent } from './subagents';
import { getWorldEntries, getWorldEntriesDeclaration, searchWorld, searchWorldDeclaration, worldEntryRefsSchema, type WorldLookup } from './worldLookup';

export { createSubagentBatch, recentNamedSubagents } from './subagents';
export { savedScratchpadNotes, scratchpadContext } from './scratchpad';
export type { WorldLookup } from './worldLookup';

type ToolResult = { result: JsonValue; modelResult?: JsonValue; replyResult?: JsonValue; isError?: true };
type ToolContext = {
  id: string;
  signal: AbortSignal;
  history: readonly ChatToolCall[];
  delegateTask?: RunSubagent;
  worldLookup?: WorldLookup;
};
type ToolDefinition = {
  declaration: LlmTool;
  run: (args: JsonObject, context: ToolContext) => ToolResult | Promise<ToolResult>;
};

const echoLimit = 256;
const tools: Record<ToolId, ToolDefinition> = {
  roll_dice: {
    declaration: rollDiceDeclaration,
    run: (args, { id, signal }) => rollDice(args, id, signal),
  },
  resolveCheck: {
    declaration: resolveCheckDeclaration,
    run: (args, { id, signal }) => resolveCheck(args, id, signal),
  },
  getRollDetails: {
    declaration: rollDetailsDeclaration,
    run: (args, { history }) => getRollDetails(args, history),
  },
  searchWorld: {
    declaration: searchWorldDeclaration,
    run: (args, { worldLookup, signal }) => worldLookup ? searchWorld(args, worldLookup, signal) : noWorld,
  },
  getWorldEntries: {
    declaration: getWorldEntriesDeclaration,
    run: (args, { worldLookup }) => worldLookup ? getWorldEntries(args, worldLookup) : noWorld,
  },
  test_echo: {
    declaration: {
      name: 'test_echo',
      description: 'Test the tool connection by returning the supplied text unchanged.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Text to return unchanged.', minLength: 1, maxLength: echoLimit } },
        required: ['text'],
      },
    },
    run({ text }) {
      if (typeof text !== 'string' || !text.length || !text.isWellFormed() || Array.from(text).length > echoLimit) {
        return { result: `Set text to a string between 1 and ${echoLimit} characters.`, isError: true };
      }
      return { result: { text } };
    },
  },
  [scratchpadToolId]: {
    declaration: {
      name: scratchpadToolId,
      description: 'Record a short working note when it helps a later step or turn. Save an actionable plan, a consistency check, or a relevant fact already in context. '
        + 'Returns recorded: true on success. Notes can carry forward in conversation history, and the user can reveal them outside GM mode. '
        + 'Keep credentials out of notes. Avoid duplicate notes and quoting notes in the reply.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Free-form note for this and later turns.', minLength: 1, maxLength: scratchpadTextLimit },
        },
        required: ['text'],
      },
    },
    run({ text }) {
      if (readScratchpadText(text) === undefined) {
        return { result: `Set text to a non-empty string of at most ${scratchpadTextLimit} characters.`, isError: true };
      }
      return { result: { recorded: true } };
    },
  },
  subagent: {
    declaration: {
      name: 'subagent',
      description: 'Delegate a self-contained subtask that benefits from specialized instructions or independent work. The agent receives your task and its own instance history, when available. Include the goal, relevant dialogue facts, and the expected result in task. Pass worldRefs for selected world material so you can omit its text from task. '
        + 'Pass agentId to use a saved agent, or omit it for a temporary agent. Use distinct names for parallel instances. For follow-ups in this chat, reuse the same agentId and original name if supplied, or reuse the name of a named temporary agent. Returns an answer and may include rollIds.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'Self-contained task with the goal, relevant context from the main chat, and expected result.', minLength: 1, maxLength: delegatedTaskLimit },
          agentId: { type: 'string', description: 'Optional saved agent ID. Omit it to create a temporary agent with the default tool permissions.' },
          name: { type: 'string', description: 'Optional instance name. Reuse it for a follow-up or use a distinct name for an independent run.', minLength: 1, maxLength: subagentNameLimit },
          worldRefs: { ...worldEntryRefsSchema, description: 'Optional world entry refs for this task. Copy the original refs from the chat context or searchWorld. The agent must use the chat world and have getWorldEntries enabled.' },
          inputs: { type: 'object', additionalProperties: true, description: 'Named input values for the selected saved agent. Follow the input names, types and required flags in its catalog entry.' },
        },
        required: ['task'],
      },
    },
    async run({ task, name, agentId, worldRefs, inputs }, { delegateTask, signal, id }): Promise<ToolResult> {
      const input = readDelegatedTask(task);
      if (!input) return { result: `Set task to a non-empty string of at most ${delegatedTaskLimit} characters.`, isError: true };
      const agent = readSubagentName(name);
      if (name !== undefined && !agent) return { result: `Set name to a non-empty name of at most ${subagentNameLimit} characters.`, isError: true };
      if (agentId !== undefined && !isAgentId(agentId)) {
        return { result: 'Set agentId to an available saved agent ID.', isError: true };
      }
      const refs = readWorldEntryRefs(worldRefs);
      if (worldRefs !== undefined && !refs) {
        return { result: `Set worldRefs to an array of 1 to ${worldEntryRefLimit} original world entry refs, including sectionId or source when present.`, isError: true };
      }
      const values = readAgentInputValues(inputs);
      if (inputs !== undefined && !values) return { result: 'Set inputs to an object of named input values.', isError: true };
      if (!delegateTask) return { result: 'Subagent delegation is unavailable.', isError: true };
      const { result, isError, toolCalls } = await delegateTask({ task: input, name: agent, agentId, ...(refs && { worldRefs: refs }),
        ...(values && { inputs: values }) }, signal, id);
      if (!toolCalls?.length) return { result, isError };
      return {
        result: typeof result === 'string' ? { error: result, toolCalls } : { ...result, toolCalls },
        modelResult: result, isError,
      };
    },
  },
};

const noWorld = { result: 'No world is available for this run.', isError: true } satisfies ToolResult;

export function toolDeclaration(id: ToolId): LlmTool {
  return tools[id].declaration;
}

export function toolDeclarations(enabled: readonly ToolId[], worldLookup?: WorldLookup) {
  return toolIds.filter((id) => enabled.includes(id) && (worldLookup || !isWorldLookupToolId(id)))
    .map(toolDeclaration);
}

export async function runToolCall(
  { id, name, arguments: args }: LlmToolCall, enabled: readonly ToolId[], context: ToolContext,
) {
  context.signal.throwIfAborted();
  const { result, modelResult, replyResult, isError }: ToolResult = isToolId(name) && enabled.includes(name)
    ? await tools[name].run(args, context)
    : { result: 'Tool is not enabled.', isError: true };
  const entry: ChatToolCall = { id: context.id, name, arguments: args, result, modelResult, isError };
  const message: Extract<LlmMessage, { role: 'tool' }> = {
    role: 'tool', callId: id, content: replyResult !== undefined ? replyResult : modelResult !== undefined ? modelResult : result, isError,
  };
  return { entry, message };
}
