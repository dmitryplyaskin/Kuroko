import type { PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import { createTranslationPlugin } from '../plugins/translation/plugin';
import { createTranslator } from '../plugins/translation/providers';
import { createFrontendPluginRouter } from '../plugins/frontendRouter';
import type { SavedChat } from '@kuroko/contracts/chat';
import { personaRequestByteLimit } from '@kuroko/contracts/personas';
import { realmRequestByteLimit } from '@kuroko/contracts/realms';
import { toolDeclarations } from '@kuroko/tool-runtime';
import { withChatInstruction, withChatScenes } from '@kuroko/tool-runtime/chatHistory';
import type { Database } from 'bun:sqlite';
import { json, Router } from 'express';
import { createAgentsRouter } from '../agents/agentsRouter';
import { createAgentsStore } from '../agents/agentsStore';
import { createAccountStore } from '../auth/accountStore';
import { createAuthRouter } from '../auth/authRouter';
import { createChatSettingsStore } from '../chat-settings/chatSettingsStore';
import { createChatSettingsRouter } from '../chat-settings/chatSettingsRouter';
import { createChatRouter } from '../chat/chatRouter';
import { createChatStatus } from '../chat/chatStatus';
import { createChatStore } from '../chat/chatStore';
import { createGmReply } from '../chat/gmReply';
import { createWorkerRuntime } from '../chat/workerRuntime';
import { createWorkerSettingsRouter } from '../chat/workerSettingsRouter';
import { createConnectionStore } from '../connection/connectionStore';
import { createConnectionRouter } from '../connection/connectionRouter';
import { createProviderConnections } from '../connection/providerConnections';
import { createProviderKeyStore } from '../connection/providerKeyStore';
import { createInstructionRouter } from '../instructions/instructionRouter';
import { createInstructionStore } from '../instructions/instructionStore';
import { createChatPrompt, createChatTemplate, renderChatOpening } from '../instructions/chatPrompt';
import { createPromptRenderer, PromptTemplateError } from '../instructions/promptTemplate';
import { countTextTokens, createLlmRouter } from '../llm/llmRouter';
import { createLlmService } from '../llm/llmService';
import { createTokenCounter } from '../llm/tokenCounter';
import { createPersonaBindingsStore } from '../personas/personaBindingsStore';
import { createPersonaRouter } from '../personas/personaRouter';
import { createPersonaStore } from '../personas/personaStore';
import { createRealmRouter } from '../realms/realmRouter';
import { createRealmStore } from '../realms/realmStore';
import { readWorldSearchServices, type WorldSearchServices } from '../realms/semantic/config';
import { createWorldSearchManager } from '../realms/semantic/manager';
import { createWorldSearchSettingsRouter } from '../realms/semantic/settingsRouter';
import { createWorldSearchSettingsStore } from '../realms/semantic/settingsStore';
import { createWorldLookup } from '../realms/worldLookup';
import { createDelegateTask, createSubagentToolDescriptions } from '../tools/delegateTask';
import { createToolsRouter } from '../tools/toolsRouter';
import { createToolsStore } from '../tools/toolsStore';

export function createApiRouter(db: Database, vaultKey: Buffer, secureCookie: boolean,
  worldSearch?: { services: WorldSearchServices; signal: AbortSignal }, tokenizerCacheDir?: string, pluginPolicy: PluginPolicy = { mode: 'disabled', allowlist: [] },
  sceneWorkerSignal?: AbortSignal,
) {
  const router = Router();
  const keys = createProviderKeyStore(db, vaultKey);
  const presets = createConnectionStore(db, keys);
  const connections = createProviderConnections();
  const tokenCounter = createTokenCounter(presets, keys, connections, tokenizerCacheDir);
  const llm = createLlmService(presets, keys, connections, tokenCounter);
  const instructions = createInstructionStore(db);
  const realms = createRealmStore(db, instructions);
  const personas = createPersonaStore(db);
  const personaBindings = createPersonaBindingsStore(db);
  const renderPrompt = createPromptRenderer(realms.find, personas.find, personas.active);
  const chatTemplate = createChatTemplate(instructions, renderPrompt, realms.instructions);
  const workers = createWorkerRuntime(db, llm, sceneWorkerSignal);
  const chats = createChatStore(db, realms.find, renderPrompt, chatTemplate, personas, personaBindings, workers.schedule);
  const translation = createTranslationPlugin(db, vaultKey, presets, chats, chatTemplate, createTranslator(llm));
  const preparePrompt = createChatPrompt(chatTemplate, personas.selection, workers.read);
  const worldExists = (userId: number, id: string) => realms.find(userId, id) !== null;
  const tools = createToolsStore(db);
  const agents = createAgentsStore(db);
  const worldSearchSettings = createWorldSearchSettingsStore(db, keys);
  const semantic = createWorldSearchManager(db, realms.find, worldSearchSettings, keys, worldSearch?.services ?? readWorldSearchServices({}));
  if (worldSearch) semantic.start(worldSearch.signal);
  const { router: authRouter, requireUser } = createAuthRouter(createAccountStore(db), secureCookie, semantic.requestCleanup);
  const worldLookup = createWorldLookup(realms.find, semantic);
  const delegateTask = createDelegateTask(llm, tools, agents, renderPrompt, worldLookup, chatTemplate);
  const describeTools = createSubagentToolDescriptions(agents, tools, renderPrompt);
  const gmReply = createGmReply(chats, llm, tools.list, delegateTask, describeTools, preparePrompt, worldLookup, agents.catalog);

  function countChatTokens(userId: number, chat: SavedChat, draft: string, signal: AbortSignal) {
    const preview: SavedChat = draft ? { ...chat, messages: [...chat.messages, {
      role: 'user', text: draft, id: (chat.messages.at(-1)?.id ?? 0) + 1, time: Date.now(),
    }] } : chat;
    const { messages, tools: declarations } = chat.gmMode ? gmReply.prepare(userId, preview) : (() => {
      const prompt = preparePrompt(userId, preview, preview.messages);
      return { messages: withChatInstruction(prompt.text, withChatScenes(prompt.scenes, prompt.messages)), tools: toolDeclarations(tools.list(userId)) };
    })();
    const last = messages.at(-1);
    return tokenCounter.count(userId, {
      messages, tools: declarations, gmMode: chat.gmMode,
      draft: draft && last?.role === 'user' ? last.content : undefined,
    }, signal);
  }

  async function countLoggedTokens(userId: number, chat: SavedChat, signal: AbortSignal) {
    const archive = tokenCounter.archived(chat.activity ?? [], signal);
    if (!chat.messages[0]?.realmStart) return archive;
    let opening;
    try {
      opening = renderChatOpening(chat.messages, chatTemplate(userId, chat).render);
    } catch (error) {
      if (!(error instanceof PromptTemplateError)) throw error;
    }
    if (!opening) return archive;
    const [counts, openingTokens] = await Promise.all([archive, tokenCounter.countOpening(userId, opening, signal)]);
    return { ...counts, ...(openingTokens !== undefined && { openingTokens }) };
  }

  router.post('/llm/text-tokens', requireUser, json({ limit: realmRequestByteLimit }), countTextTokens(tokenCounter.countEditorText, tools.subagentPresetId));
  router.use('/llm', requireUser, json({ limit: '4mb' }), createLlmRouter(llm, delegateTask, describeTools, chats.find));
  router.use('/chats', requireUser, json({ limit: '8mb' }), createChatRouter(chats, gmReply,
    createChatStatus(chats.replyActivity, presets, personas, chatTemplate, tools, agents), countChatTokens, countLoggedTokens,
    preparePrompt, workers.beforeReply, workers.statusForChat, chatTemplate, translation.transforms));
  router.use('/plugins/translation', requireUser, json({ limit: '256kb' }), translation.router);
  router.use('/realms', requireUser, json({ limit: realmRequestByteLimit }), createRealmRouter(realms, personas.find, semantic));
  router.use('/personas', requireUser, json({ limit: personaRequestByteLimit }), createPersonaRouter(personas, personaBindings, renderPrompt));
  router.use('/frontend-plugins', json({ limit: '3mb' }), createFrontendPluginRouter(db, pluginPolicy, requireUser));
  router.use(json({ limit: '128kb' }));
  router.get('/health', (_request, response) => {
    response.json({ status: 'ok' });
  });
  router.use('/auth', authRouter);
  router.use('/agents', requireUser, createAgentsRouter(agents, worldExists, renderPrompt));
  router.use('/settings/chat', requireUser, createChatSettingsRouter(createChatSettingsStore(db)));
  router.use('/settings/instructions', requireUser, createInstructionRouter(instructions, chats.find, worldExists, renderPrompt, preparePrompt));
  router.use('/settings/tools', requireUser, createToolsRouter(tools, presets.listPresets));
  router.use('/settings/workers', requireUser, createWorkerSettingsRouter(workers, presets));
  router.use('/settings/connection', requireUser, createConnectionRouter(presets, keys, connections));
  router.use('/settings/embeddings', requireUser, createWorldSearchSettingsRouter(worldSearchSettings, semantic, keys));

  return router;
}
