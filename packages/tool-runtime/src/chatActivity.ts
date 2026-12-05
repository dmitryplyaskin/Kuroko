import { sceneSnapshotData, type ChatActivityEntry, type ChatInstructionDetails, type ChatSceneContext } from '@kuroko/contracts/chat';
import type { JsonObject, LlmCompletion, LlmRequest, LlmTool } from '@kuroko/contracts/llm';

export function chatInstructionActivity(instruction: string): ChatActivityEntry {
  const details = { instruction, systemOnly: true } satisfies ChatInstructionDetails;
  return { id: '0', kind: 'instruction', status: 'completed', time: Date.now(), details };
}

export function chatSceneActivity({ workerId, workerName, state, throughMessageId }: ChatSceneContext, index: number): ChatActivityEntry {
  return { id: `0/${index + 1}`, name: workerName, kind: 'scene', status: 'completed', time: Date.now(),
    details: { workerId, state: sceneSnapshotData(state), throughMessageId } };
}

export function createChatActivity<T>(report: (entry: ChatActivityEntry) => T) {
  let nextId = 0;
  return (kind: ChatActivityEntry['kind'], details: JsonObject, name?: string) => {
    const entry: ChatActivityEntry = { id: String(++nextId), kind, time: Date.now(), name, details, status: 'running' };
    return {
      ready: report(entry),
      id: entry.id,
      finish(status: Exclude<ChatActivityEntry['status'], 'running'>, details: JsonObject, name = entry.name) {
        return report({ ...entry, name, status, duration: Math.max(0, Date.now() - entry.time), details: { ...entry.details, ...details } });
      },
    };
  };
}

export function modelToolDetails(tools: readonly LlmTool[] | undefined): JsonObject {
  if (!tools?.length) return {};
  // Keep tool metadata small relative to the chat snapshot saved after each turn.
  if (new TextEncoder().encode(JSON.stringify(tools)).byteLength > 64 * 1024) return { toolDefinitionsOmitted: true };
  return { toolDefinitions: [...tools] };
}

export async function recordModelRequest(
  start: ReturnType<typeof createChatActivity>, { messages, tools, includeToolDefinitions, ...options }: LlmRequest,
  generate: (onTools: (tools: LlmTool[]) => void) => Promise<LlmCompletion>, signal: AbortSignal,
  errorCode: (error: unknown) => string, loggedInput?: string,
) {
  const last = messages.at(-1);
  const model = start('model', {
    request: {
      ...options, messageCount: messages.length, tools: tools?.map(({ name }) => name) ?? [],
      ...(last?.role === 'user' && { input: loggedInput ?? last.content }),
    },
  });
  await model.ready;
  let completion: LlmCompletion;
  let sentTools: LlmTool[] | undefined;
  try {
    completion = await generate((definitions) => { sentTools = definitions; });
  } catch (error) {
    await model.finish(signal.aborted ? 'stopped' : 'failed', { error: errorCode(error), ...modelToolDetails(sentTools) });
    throw error;
  }
  await model.finish('completed', { response: completion, ...modelToolDetails(includeToolDefinitions ? sentTools : tools) }, completion.model);
  return completion;
}
