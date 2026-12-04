import { isAgentId } from '@kuroko/contracts/agents';
import type { ChatToolCall } from '@kuroko/contracts/chat';
import type { JsonObject, JsonValue, LlmMessage, LlmTool, LlmToolCall } from '@kuroko/contracts/llm';
import { delegatedTaskLimit, isToolId, isWorldLookupToolId, readDelegatedTask, readScratchpadText, readSubagentName, scratchpadTextLimit, scratchpadToolId, subagentNameLimit, toolIds, type ToolId } from '@kuroko/contracts/tools';
import { getRollDetails, rollDetailsDeclaration } from './getRollDetails';
import { resolveCheck, resolveCheckDeclaration } from './resolveCheck';
import { rollDice, rollDiceDeclaration } from './rollDice';
import type { RunSubagent } from './subagents';
import { getWorldEntries, getWorldEntriesDeclaration, searchWorld, searchWorldDeclaration, type WorldLookup } from './worldLookup';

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
      description: 'Write a working note and take another step before finishing the current reply. Notes also carry forward in conversation history. Record useful plans, checks, or unrevealed story facts already in context. Then act on the note or finish the reply. Avoid duplicating notes, quoting them in the reply, or including credentials. The user can reveal notes outside GM mode.',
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
      description: 'Delegate a task and wait for its answer. Pass agentId to use a saved agent’s instructions and tools. Use distinct names to run independent instances in parallel, including with the same agentId. Reuse the same agentId and name, when provided, to continue an instance’s history in this chat.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The task and any relevant context.', minLength: 1, maxLength: delegatedTaskLimit },
          agentId: { type: 'string', description: 'Optional saved agent ID. Omit it to create a temporary agent with the default tool permissions.' },
          name: { type: 'string', description: 'Optional instance name. With a saved agent ID, use distinct names for independent runs of that agent.', minLength: 1, maxLength: subagentNameLimit },
        },
        required: ['task'],
      },
    },
    async run({ task, name, agentId }, { delegateTask, signal, id }): Promise<ToolResult> {
      const input = readDelegatedTask(task);
      if (!input) return { result: `Set task to a non-empty string of at most ${delegatedTaskLimit} characters.`, isError: true };
      const agent = readSubagentName(name);
      if (name !== undefined && !agent) return { result: `Set name to a non-empty name of at most ${subagentNameLimit} characters.`, isError: true };
      if (agentId !== undefined && !isAgentId(agentId)) {
        return { result: 'Set agentId to an available saved agent ID.', isError: true };
      }
      if (!delegateTask) return { result: 'Subagent delegation is unavailable.', isError: true };
      const { result, isError, toolCalls } = await delegateTask({ task: input, name: agent, agentId }, signal, id);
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
