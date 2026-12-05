import { readAgentInputDefinitions, readAgentInputValues } from '@kuroko/contracts/agentInputs';
import type { SavedChat } from '@kuroko/contracts/chat';
import { errorBody } from '@kuroko/contracts/errors';
import { instructionPresetTextLimit, isWorldBinding, readInstructionContent, readInstructionText, type ActiveChatInstruction, type CreateInstructionPreset, type InstructionBindingContext,
  type InstructionPreview, type InstructionPreviewWorld } from '@kuroko/contracts/instructions';
import { isPresetRevision, readPresetName } from '@kuroko/contracts/presets';
import { orderedRealmRecords, type SavedRealm } from '@kuroko/contracts/realms';
import { Router, type RequestHandler } from 'express';
import { AgentInputError, type createAgentInstructionRenderer } from '../agents/resolveAgentInputs';
import { createPresetRouter, respondToPresetWrite } from '../http/presetRouter';
import { LlmError } from '../llm/llmErrors';
import type { createWorldLookup } from '../realms/worldLookup';
import type { createInstructionStore } from './instructionStore';
import type { createInstructionBindings } from './instructionBindings';
import type { createChatPrompt } from './chatPrompt';
import { PromptTemplateError, validatePromptTemplate, type createPromptRenderer } from './promptTemplate';

function bindingContext({ realmId, chatId }: Record<string, unknown>): InstructionBindingContext | undefined {
  if (realmId !== undefined && (typeof realmId !== 'string' || !isWorldBinding(realmId))) return;
  if (chatId !== undefined && (typeof chatId !== 'string' || (!isWorldBinding(chatId) && !/^[a-f0-9]{32}$/.test(chatId)))) return;
  return { realmId, chatId };
}

function isBindingId(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && isWorldBinding(value));
}

export function createInstructionRouter(
  store: ReturnType<typeof createInstructionStore>,
  findChat: (userId: number, id: string) => SavedChat | null,
  findWorld: (userId: number, id: string) => SavedRealm | null,
  render: ReturnType<typeof createPromptRenderer>,
  preparePrompt: ReturnType<typeof createChatPrompt>,
  bindings: ReturnType<typeof createInstructionBindings>,
  renderAgent: ReturnType<typeof createAgentInstructionRenderer>,
  worldLookup: ReturnType<typeof createWorldLookup>,
) {
  const router = Router();
  router.get('/', (_request, response) => { response.json(store.read(response.locals.user.id)); });
  router.get('/bindings', (request, response) => {
    const context = bindingContext(request.query);
    if (context) response.json(bindings.read(response.locals.user.id, context));
    else response.status(400).json(errorBody('invalid_request'));
  });
  router.put('/bindings', (request, response) => {
    const context = bindingContext(request.query);
    const { scope, presetId, expectedPresetId } = request.body ?? {};
    if (!context || !isBindingId(presetId) || !isBindingId(expectedPresetId) ||
      (scope !== 'default' && scope !== 'world' && scope !== 'chat') ||
      (scope === 'world' && !context.realmId) || (scope === 'chat' && !context.chatId)) {
      response.status(400).json(errorBody('invalid_request'));
      return;
    }
    const result = bindings.change(response.locals.user.id, context, { scope, presetId, expectedPresetId });
    if (typeof result === 'string') response.status(result === 'preset_conflict' ? 409 : 404).json(errorBody(result));
    else response.json(result);
  });
  router.get('/active', (request, response) => {
    const userId: number = response.locals.user.id;
    const chatId = request.query.chat;
    if (chatId === undefined) {
      response.json({ text: store.active(userId)?.text || null } satisfies ActiveChatInstruction);
      return;
    }
    if (typeof chatId !== 'string' || !chatId) { response.status(400).json(errorBody('invalid_request')); return; }
    const chat = findChat(userId, chatId);
    if (!chat) { response.status(404).json(errorBody('chat_not_found')); return; }
    const replace = request.query.replace;
    if (replace !== undefined && (typeof replace !== 'string' || !/^\d+$/.test(replace) ||
        chat.messages.at(-1)?.role !== 'assistant' || chat.messages.at(-1)?.id !== Number(replace))) {
      response.status(409).json(errorBody('chat_conflict'));
      return;
    }
    try {
      response.json(preparePrompt(userId, chat, replace === undefined ? chat.messages : chat.messages.slice(0, -1)));
    } catch (error) {
      if (error instanceof PromptTemplateError) response.status(422).json(error.body);
      else if (error instanceof LlmError) response.status(error.status).json(error.body);
      else throw error;
    }
  });
  router.get('/preview/worlds/:id', (request, response) => {
    const saved = findWorld(response.locals.user.id, request.params.id);
    if (!saved) { response.status(404).json(errorBody('realm_not_found')); return; }
    const { title, starts } = saved.realm;
    response.json({ title, starts: orderedRealmRecords(starts ?? []).map(({ record: { id, title } }) => ({ id, title })) } satisfies InstructionPreviewWorld);
  });
  router.post('/preview', (request, response) => {
    const text = readInstructionText(request.body?.text, instructionPresetTextLimit);
    const { chatTitle, gmMode, agentName, worldId, startId, agentInputs } = request.body ?? {};
    if (!text || !isWorldBinding(worldId) || (agentName !== undefined && (typeof agentName !== 'string' || agentName.length > 128 || !agentName.isWellFormed())) ||
        (chatTitle !== undefined && (typeof chatTitle !== 'string' || chatTitle.length > 128 || !chatTitle.isWellFormed())) ||
        (gmMode !== undefined && typeof gmMode !== 'boolean')) {
      response.status(400).json(errorBody('instruction_text_invalid', 'text'));
      return;
    }
    if (startId !== undefined && (typeof startId !== 'string' || !startId || !startId.isWellFormed() || !worldId)) {
      response.status(400).json(errorBody('invalid_request', 'startId'));
      return;
    }
    const userId: number = response.locals.user.id;
    const world = worldId ? findWorld(userId, worldId) : null;
    if (worldId && !world) { response.status(404).json(errorBody('realm_not_found')); return; }
    if (startId !== undefined && !world?.realm.starts?.some(({ id }) => id === startId)) {
      response.status(404).json(errorBody('realm_start_not_found', 'startId'));
      return;
    }
    const definitions = readAgentInputDefinitions(agentInputs?.definitions);
    const values = readAgentInputValues(agentInputs?.values);
    if (agentInputs !== undefined && (agentName === undefined || !definitions || !values)) {
      response.status(400).json(errorBody('agent_input_invalid'));
      return;
    }
    try {
      const result = agentName === undefined
        ? render(userId, { chat: { title: chatTitle ?? 'Example scene', gm_mode: gmMode ?? false } }, worldId, startId)(text,
          { outputLimit: instructionPresetTextLimit }).trim()
        : renderAgent(userId, { name: agentName, instruction: text, worldId, startId, definitions, values,
          world: definitions?.length ? worldLookup(userId, worldId) : undefined });
      response.json({ text: result } satisfies InstructionPreview);
    } catch (error) {
      if (error instanceof AgentInputError) response.status(422).json(errorBody('agent_input_invalid', error.field));
      else if (error instanceof PromptTemplateError) response.status(422).json(error.body);
      else throw error;
    }
  });
  router.delete('/active', (_request, response) => {
    const userId: number = response.locals.user.id;
    store.clearActive(userId);
    response.json(store.read(userId));
  });

  const save: RequestHandler<{ id?: string }> = (request, response) => {
    const userId: number = response.locals.user.id;
    const { id } = request.params;
    const worldId = request.body?.worldId;
    const content = readInstructionContent(request.body ?? {});
    if (!content || !isWorldBinding(worldId)) {
      response.status(400).json(errorBody('instruction_text_invalid', 'text'));
      return;
    }
    if (worldId && !findWorld(userId, worldId)) { response.status(404).json(errorBody('realm_not_found')); return; }
    const draft = { ...content, worldId };
    try {
      validatePromptTemplate(content.text);
    } catch (error) {
      if (!(error instanceof PromptTemplateError)) throw error;
      response.status(422).json(error.body);
      return;
    }
    if (id) {
      const revision: unknown = request.body?.revision;
      if (!isPresetRevision(revision)) {
        response.status(400).json(errorBody('preset_settings_invalid', 'revision'));
        return;
      }
      respondToPresetWrite(response, store.savePreset(userId, id, { ...draft, revision }), () => store.read(userId));
      return;
    }
    const name = readPresetName(request.body?.name);
    if (!name) {
      response.status(400).json(errorBody('preset_name_invalid', 'name'));
      return;
    }
    const apply: unknown = request.body?.apply;
    if (apply !== undefined && typeof apply !== 'boolean') {
      response.status(400).json(errorBody('preset_settings_invalid', 'apply'));
      return;
    }
    const input: CreateInstructionPreset = { ...draft, name, apply };
    respondToPresetWrite(response, store.createPreset(userId, input.name, input, input.apply), () => store.read(userId), 201);
  };

  router.post('/presets', save);
  router.put('/presets/:id', save);
  router.use('/presets', createPresetRouter(store));
  return router;
}
