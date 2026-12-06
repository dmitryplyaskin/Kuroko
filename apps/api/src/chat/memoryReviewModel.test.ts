import { expect, test } from 'bun:test';
import type { ChatMessage } from '@kuroko/contracts/chat';
import type { ChatMemoryProposal } from '@kuroko/contracts/chatMemory';
import { defaultConnectionSettings, type ConnectionPreset } from '@kuroko/contracts/connectionSettings';
import type { createLlmService } from '../llm/llmService';
import { extractMemory, memoryChunks, memoryRequestBudget, memoryTranscript, proposeMemory } from './memoryReviewModel';

test('fits extraction and reconciliation requests to the preset and consumes all candidates in order', async () => {
  const preset: ConnectionPreset = { ...defaultConnectionSettings, id: 'memory', name: 'Memory', revision: 0,
    provider: 'openai', model: 'gpt-4o', keyId: null, contextTokens: 1024 };
  const fits = memoryRequestBudget(preset);
  const text = 'Хранитель ключей встречает путника у дальних ворот в полнолуние. 🗝️ '.repeat(180);
  const history: ChatMessage[] = [
    { id: 1, role: 'user', text: 'Что произошло у ворот?', time: 1 },
    { id: 2, role: 'assistant', text, time: 2 },
  ];
  const transcript = memoryTranscript(history)!;
  const chunks = memoryChunks(transcript, [], fits);
  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.flatMap(({ dialogue }) => dialogue).filter(({ id }) => id === 2).map((part) => part.text).join('')).toBe(text);
  expect(chunks.every(({ dialogue }) => dialogue.every(({ text }) => text.isWellFormed()))).toBe(true);
  expect(() => memoryChunks(transcript, [], memoryRequestBudget({ ...preset, contextTokens: 50 })))
    .toThrow(expect.objectContaining({ code: 'payload_too_large' }));

  let batchCount = 0;
  const generate: ReturnType<typeof createLlmService>['generate'] = async (_userId, request) => {
    const [system, input] = request.messages;
    if (system?.role !== 'system' || input?.role !== 'user') throw new Error('Expected review messages');
    const body = JSON.parse(input.content);
    expect(fits(system.content, body)).toBe(true);
    let result;
    if (body.dialogue) {
      const last = body.dialogue.at(-1);
      result = { facts: [{ text: 'У ворот встречаются хранитель ключей и путник.', evidence: [{ messageId: last.id, quote: last.text.slice(0, 40) }] }] };
    } else {
      batchCount++;
      result = { proposals: body.candidates.map((candidate: object) => ({ ...candidate, op: 'add', targets: [] })) };
    }
    return { presetId: preset.id, model: preset.model, provider: preset.provider, contextTokens: preset.contextTokens,
      finishReason: 'stop', providerFinishReason: 'stop', message: { role: 'assistant', parts: [{ type: 'text', text: JSON.stringify(result) }] } };
  };
  const signal = new AbortController().signal;
  const [first] = await extractMemory(generate, 1, preset.id, transcript, chunks[0]!.dialogue, signal);
  const candidates = Array.from({ length: 10 }, (_, index) => ({
    text: `Факт ${index}. ${text.slice(0, 300)}`,
    evidence: [first!.evidence[0]!],
  }));
  const proposals: ChatMemoryProposal[] = [];
  let cursor = 0;
  while (cursor < candidates.length) {
    const result = await proposeMemory(generate, 1, preset.id, [], candidates.slice(cursor), fits, signal);
    expect(result.consumed).toBeGreaterThan(0);
    cursor += result.consumed;
    proposals.push(...result.proposals);
  }
  expect(batchCount).toBeGreaterThan(1);
  expect(proposals.map(({ text }) => text)).toEqual(candidates.map(({ text }) => text.trim()));
});
