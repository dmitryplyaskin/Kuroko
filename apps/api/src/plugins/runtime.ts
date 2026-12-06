import type { Database } from 'bun:sqlite';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Router, json, type RequestHandler } from 'express';
import { errorBody } from '@kuroko/contracts/errors';
import { jsonValue } from '../llm/json';
import { isPluginId, permitsExternalPlugin, type PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import type { ServerPluginPackage, ServerPluginStatus } from '@kuroko/contracts/serverPlugin';
import type { SavedChat } from '@kuroko/contracts/chat';
import type { JsonValue, LlmToolCall, LlmMessage } from '@kuroko/contracts/llm';
import { isToolId, toolIds } from '@kuroko/contracts/tools';
import type { ActivateServerPlugin, PluginAccountContext, PluginTool, ServerPluginActivation, ServerPluginHost, ServerPluginMigration } from '@kuroko/plugin-sdk/server';
import { ChatInputError, type RegisteredChatInput } from '../chat/chatInputTransforms';
import { readTools } from '../llm/readLlmRequest';
import { compatiblePackage, createServerPluginCatalog, packageDigest } from './catalog';
import { createPluginData, pluginJson } from './data';
import { deadline } from './deadline';
import { createPluginJobs } from './jobs';

type Data = ReturnType<typeof createPluginData>;
export type BuiltinServerPlugin = {
  id: string; version: string; mount?: string;
  activate(host: ServerPluginHost, services: { data: Data; db: Database; vaultKey: Buffer }): ServerPluginActivation;
  dataVersion?: number;
  migrate?(services: { data: Data; db: Database; vaultKey: Buffer }): void;
};

export type ServerPluginOptions = { policy: PluginPolicy; artifactDir: string; backupDir?: string; disabledBuiltins?: readonly string[]; shutdown?: AbortSignal;
  importTimeoutMs?: number };
type Services = {
  findChat(userId: number, id: string): SavedChat | null;
  renderChatTemplate(userId: number, chat: SavedChat, template: string, variables?: Record<string, JsonValue>): string;
};
type LiveTool = { tool: PluginTool; context: (userId: number, signal: AbortSignal) => PluginAccountContext };
const validPath = /^(?:\/(?:[a-zA-Z0-9_-]+|:[a-zA-Z][a-zA-Z0-9_]*))*\/?$/;
const token = /^[a-z][a-z0-9_-]{0,63}$/;
const allowedMethods = new Set(['GET', 'POST', 'PUT', 'DELETE']);
const toolErrors = { disabled: 'Tool is not enabled.', failed: 'Plugin tool failed.' };

async function importPlugin(dir: string, id: string, code: string, signal: AbortSignal) {
  const path = join(dir, `${id}-${packageDigest(code)}-${randomUUID()}.mjs`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(path, code, { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    return await deadline(import(pathToFileURL(path).href) as Promise<{ activate?: ActivateServerPlugin; migrations?: ServerPluginMigration[] }>, signal);
  } finally {
    await unlink(path).catch(() => undefined);
  }
}

export function createServerPluginRuntime(db: Database, vaultKey: Buffer, services: Services, requireUser: RequestHandler,
  builtins: readonly BuiltinServerPlugin[], options?: ServerPluginOptions) {
  const router = Router();
  const catalog = createServerPluginCatalog(db);
  const startup = new Map(options ? catalog.list().map((row) => [row.id, row]) : []);
  const jobs = createPluginJobs(db);
  const inputs = new Map<string, RegisteredChatInput>();
  const tools = new Map<string, LiveTool>();
  const states = new Map<string, ServerPluginStatus>();
  const mounts = new Set(builtins.map((plugin) => plugin.mount ?? `/${plugin.id}`));
  const activePackages = new Map<string, ServerPluginPackage>();
  const lifetimes: { cancel: AbortController; drain?: () => Promise<void>; stop?: ServerPluginActivation['stop'] }[] = [];
  const listeners: ((userId: number, chat: SavedChat) => void)[] = [];
  const accountLifetimes = new Map<number, AbortController>();
  const accountExists = db.query('SELECT 1 FROM users WHERE id = ?');
  const getVersion = db.query<{ version: number }, [string]>('SELECT version FROM plugin_data_versions WHERE plugin_id = ?');
  const setVersion = db.query(`INSERT INTO plugin_data_versions (plugin_id, version) VALUES (?, ?)
    ON CONFLICT (plugin_id) DO UPDATE SET version = excluded.version`);
  const stopSignal = options?.shutdown ?? new AbortController().signal;

  function accountSignal(userId: number) {
    let controller = accountLifetimes.get(userId);
    if (controller) return controller.signal;
    if (!accountExists.get(userId)) return AbortSignal.abort();
    controller = new AbortController();
    accountLifetimes.set(userId, controller);
    return controller.signal;
  }

  function activate(status: ServerPluginStatus, mount: string, dataVersion: number,
    start: (host: ServerPluginHost, data: Data) => ServerPluginActivation, migrate: (data: Data, from: number) => void) {
    const id = status.id;
    const data = createPluginData(db, vaultKey, id);
    const cancel = new AbortController();
    const signal = AbortSignal.any([stopSignal, cancel.signal]);
    let activation: ServerPluginActivation | undefined;
    const context = (userId: number, requestSignal: AbortSignal): PluginAccountContext => {
      const callSignal = AbortSignal.any([signal, requestSignal, accountSignal(userId)]);
      return {
        userId, data: data.account(userId, callSignal), signal: callSignal,
        findChat(chatId) { callSignal.throwIfAborted(); return services.findChat(userId, chatId); },
        renderChatTemplate(chatId, template, variables) {
          callSignal.throwIfAborted();
          const chat = services.findChat(userId, chatId);
          if (!chat) throw new ChatInputError('chat_not_found', 404);
          return services.renderChatTemplate(userId, chat, template, variables);
        },
        enqueue(name, payload) {
          callSignal.throwIfAborted();
          if (!activation?.jobs || !Object.hasOwn(activation.jobs, name)) throw new Error('Unknown plugin job');
          jobs.enqueue(id, name, userId, payload);
        },
      };
    };
    let reason: ServerPluginStatus['reason'] = 'migration';
    const pluginRouter = Router();
    try {
      const previous = getVersion.get(id)?.version;
      if (previous !== undefined && previous < dataVersion && options?.backupDir) {
        mkdirSync(options.backupDir, { recursive: true, mode: 0o700 });
        db.run('VACUUM INTO ?', [join(options.backupDir, `${id}-${previous}-${randomUUID()}.sqlite`)]);
      }
      db.transaction(() => {
        const savedVersion = getVersion.get(id);
        const from = savedVersion?.version ?? 0;
        if (from > dataVersion) throw new Error('Plugin schema is newer than this package');
        if (from < dataVersion) {
          migrate(data, from);
        }
        if (!savedVersion || from !== dataVersion) setVersion.run(id, dataVersion);
        reason = 'registration';
        activation = start({ data: data.scopedInstance(signal), signal }, data);
        if (activation && typeof activation === 'object' && 'then' in activation) {
          void Promise.resolve(activation).catch(() => undefined);
          throw new Error('Plugin activation must be synchronous');
        }
        if (!activation || typeof activation !== 'object') throw new Error('Invalid plugin activation');
        const paths = new Set<string>();
        for (const route of activation.routes ?? []) {
          const path = route.path.replace(/\/$/, '') || '/';
          const key = route.method + path.replace(/:[a-zA-Z0-9_]+/g, ':param');
          if (!allowedMethods.has(route.method) || !validPath.test(path) || paths.has(key) || typeof route.run !== 'function') throw new Error('Invalid plugin route');
          paths.add(key);
          pluginRouter.route(path).all((request, response, next) => {
            if (request.method !== route.method) { next(); return; }
            const controller = new AbortController();
            const close = () => controller.abort();
            response.once('close', close);
            const call = context(response.locals.user.id, AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]));
            return deadline(Promise.resolve().then(() => {
              call.signal.throwIfAborted();
              return route.run({ ...call, params: request.params as Record<string, string>, body: request.body });
            }), call.signal).then((result) => {
              const statusCode = result.status ?? 200;
              if (!Number.isInteger(statusCode) || statusCode < 200 || statusCode > 599 ||
                  (result.body !== undefined && !jsonValue(result.body))) throw new Error('Invalid plugin response');
              if (result.body === undefined) response.status(result.status ?? 204).end();
              else response.status(statusCode).type('application/json').send(pluginJson(result.body));
            }).catch(() => {
              if (!response.destroyed && !response.headersSent) response.status(call.signal.aborted ? 504 : 500)
                .json(errorBody(call.signal.aborted ? 'timeout' : 'server_error'));
            }).finally(() => response.off('close', close));
          });
        }
        const registeredInputs = new Set<string>();
        for (const input of activation.inputs ?? []) {
          if (!isPluginId(input.id) || input.id.length > 80 || (input.id !== id && !input.id.startsWith(`${id}.`)) || inputs.has(input.id) ||
              registeredInputs.has(input.id) || typeof input.run !== 'function' || (input.revision !== undefined && typeof input.revision !== 'function')) {
            throw new Error('Invalid chat input registration');
          }
          registeredInputs.add(input.id);
        }
        const declarations = readTools(activation.tools?.map(({ declaration }) => declaration));
        if (declarations.length + tools.size + toolIds.length + 1 > 128) throw new Error('Too many tools');
        for (const tool of activation.tools ?? []) {
          const name = tool.declaration.name;
          if (isToolId(name) || name === 'publishScene' || tools.has(name) ||
              typeof tool.run !== 'function' || (tool.available !== undefined && typeof tool.available !== 'function')) throw new Error('Invalid tool registration');
        }
        if ((activation.stop !== undefined && typeof activation.stop !== 'function') ||
            (activation.onChatSaved !== undefined && typeof activation.onChatSaved !== 'function') ||
            Object.entries(activation.jobs ?? {}).some(([name, handler]) => !token.test(name) || typeof handler !== 'function')) {
          throw new Error('Invalid lifecycle registration');
        }
      }).immediate();
    } catch {
      cancel.abort();
      if (typeof activation?.stop === 'function') void Promise.resolve().then(() => activation?.stop?.()).catch(() => undefined);
      console.warn('server_plugin_failed', { id, version: status.version, reason });
      return { ...status, state: 'failed', reason } satisfies ServerPluginStatus;
    }

    router.use(mount, requireUser, json({ limit: '256kb' }), pluginRouter);
    for (const input of activation!.inputs ?? []) {
      inputs.set(input.id, {
        revision: input.revision && ((userId) => input.revision!(context(userId, signal))),
        async run({ userId, chat, text, signal: requestSignal }) {
          const call = context(userId, AbortSignal.any([requestSignal, AbortSignal.timeout(40_000)]));
          try { return await deadline(Promise.resolve().then(() => input.run({ ...call, chat, text })), call.signal); }
          catch (error) {
            requestSignal.throwIfAborted();
            if (call.signal.aborted) throw new ChatInputError('timeout', 504);
            throw error;
          }
        },
      });
    }
    for (const tool of activation!.tools ?? []) tools.set(tool.declaration.name, { tool, context });
    if (activation!.onChatSaved) listeners.push((userId, chat) => {
      const call = context(userId, AbortSignal.timeout(10_000));
      if (!call.signal.aborted) void deadline(Promise.resolve().then(() => activation!.onChatSaved?.({ ...call, chatId: chat.id, revision: chat.revision })),
        call.signal).catch(() => console.warn('plugin_event_failed', { id, event: 'chat.saved' }));
    });
    const drain = activation!.jobs && Object.keys(activation!.jobs).length ? jobs.start(id, activation!.jobs, signal, context) : undefined;
    lifetimes.push({ cancel, drain, stop: activation!.stop });
    return { ...status, state: 'active', activeVersion: status.version } satisfies ServerPluginStatus;
  }

  for (const builtin of builtins) {
    const status = { id: builtin.id, version: builtin.version, source: 'builtin', state: 'disabled' } as const;
    states.set(builtin.id, options?.disabledBuiltins?.includes(builtin.id) ? status : activate(status, builtin.mount ?? `/${builtin.id}`,
      builtin.dataVersion ?? 0, (host, data) => builtin.activate(host, { data, db, vaultKey }), (data) => builtin.migrate?.({ data, db, vaultKey })));
  }

  async function loadExternal() {
    if (!options) return;
    const rows = startup;
    const visiting = new Set<string>();
    const deadlineController = new AbortController();
    const startupTimer = setTimeout(() => deadlineController.abort(), 30_000);
    const startupSignal = AbortSignal.any([stopSignal, deadlineController.signal]);
    async function resolve(id: string): Promise<ServerPluginStatus | undefined> {
      const existing = states.get(id);
      if (existing) return existing;
      const row = rows.get(id);
      if (!row) return;
      let status: ServerPluginStatus = { id, version: row.version, source: 'external', state: 'disabled' };
      const save = (next: ServerPluginStatus) => { states.set(id, next); catalog.mark(row, next); return next; };
      if (visiting.has(id)) return save({ ...status, state: 'dependency_unavailable', reason: 'cycle' });
      if (!row.enabled) return save(status);
      if (!permitsExternalPlugin(options!.policy, id)) return save({ ...status, state: 'blocked' });
      let pkg: ServerPluginPackage;
      try { pkg = catalog.read(id, row.digest); } catch { return save({ ...status, state: 'failed', reason: 'integrity' }); }
      if (!compatiblePackage(pkg) || (getVersion.get(id)?.version ?? 0) > pkg.manifest.server.dataVersion) {
        return save({ ...status, state: 'incompatible' });
      }
      if (mounts.has(`/${id}`)) return save({ ...status, state: 'failed', reason: 'registration' });
      visiting.add(id);
      try {
        for (const [dependencyId, range] of Object.entries(pkg.manifest.dependencies)) {
          const dependency = await resolve(dependencyId);
          if (dependency?.state !== 'active' || !Bun.semver.satisfies(dependency.version, range)) {
            return states.get(id) ?? save({ ...status, state: 'dependency_unavailable', reason: 'dependency' });
          }
        }
        const module = await importPlugin(options!.artifactDir, id, pkg.server, AbortSignal.any([startupSignal, AbortSignal.timeout(options!.importTimeoutMs ?? 5000)]));
        const start = module.activate;
        if (typeof start !== 'function') throw new Error('Missing server plugin activation');
        status = activate(status, `/${id}`, pkg.manifest.server.dataVersion, start, (data, from) => {
          for (let version = from + 1; version <= pkg.manifest.server.dataVersion; version++) {
            const applicable = module.migrations?.filter((migration) => migration.version === version);
            if (applicable?.length !== 1 || typeof applicable[0]!.run !== 'function') throw new Error('Missing plugin migration');
            const result: unknown = applicable[0]!.run({ ...data.instance, accountIds: data.accountIds, account: data.account });
            if (result !== undefined) {
              void Promise.resolve(result).catch(() => undefined);
              throw new Error('Plugin migrations must be synchronous');
            }
          }
        });
        if (status.state === 'active') activePackages.set(id, pkg);
        return save(status);
      } catch {
        console.warn('server_plugin_failed', { id, version: status.version, reason: 'load' });
        return save({ ...status, state: 'failed', reason: 'load' });
      } finally {
        visiting.delete(id);
      }
    }
    try { for (const id of rows.keys()) await resolve(id); }
    finally { clearTimeout(startupTimer); }
  }

  function available(userId: number, item: LiveTool) {
    try {
      if (stopSignal.aborted) return false;
      const context = item.context(userId, stopSignal);
      if (context.signal.aborted) return false;
      const result: unknown = item.tool.available?.(context);
      if (typeof result === 'object' && result !== null && 'then' in result) void Promise.resolve(result).catch(() => undefined);
      return result === true;
    }
    catch { return false; }
  }

  async function runTool(userId: number, chatId: string | undefined, call: LlmToolCall, id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const item = tools.get(call.name);
    let result: Awaited<ReturnType<PluginTool['run']>> = { result: toolErrors.disabled, isError: true };
    if (item && available(userId, item)) {
      const scope = item.context(userId, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
      try {
        result = await deadline(Promise.resolve().then(() => item.tool.run(call.arguments, { ...scope, chatId })), scope.signal);
        pluginJson(result.result);
        if (result.modelResult !== undefined) pluginJson(result.modelResult);
      } catch {
        signal.throwIfAborted();
        result = { result: toolErrors.failed, isError: true };
      }
    }
    const entry = { id, name: call.name, arguments: call.arguments, result: result.result, modelResult: result.modelResult, isError: result.isError };
    const message: Extract<LlmMessage, { role: 'tool' }> = { role: 'tool', callId: call.id,
      content: result.modelResult === undefined ? result.result : result.modelResult, isError: result.isError };
    return { entry, message };
  }

  const ready = loadExternal();
  let stopping: Promise<void> | undefined;
  return { router, inputs, catalog, ready, activePackages,
    cancelAccount(userId: number) {
      const controller = accountLifetimes.get(userId);
      accountLifetimes.delete(userId);
      controller?.abort();
    },
    status(): ServerPluginStatus[] {
      const status = new Map(states);
      const installed = new Map(options ? catalog.list().map((row) => [row.id, row]) : []);
      for (const [id, row] of installed) {
        const running = status.get(id);
        if (row.digest !== startup.get(id)?.digest || row.enabled !== startup.get(id)?.enabled) {
          status.set(id, { ...(running ?? { id, source: 'external', state: 'disabled' }), version: row.version, pendingRestart: true });
        }
      }
      for (const id of startup.keys()) {
        const running = status.get(id);
        if (!installed.has(id) && running) {
          if (running.state === 'active') status.set(id, { ...running, pendingRestart: true });
          else status.delete(id);
        }
      }
      return [...status.values()];
    },
    chatSaved(userId: number, chat: SavedChat) { for (const listener of listeners) listener(userId, chat); },
    hasTool: (name: string) => tools.has(name),
    declarations: (userId: number) => [...tools.values()].filter((item) => available(userId, item)).map(({ tool }) => tool.declaration),
    runTool,
    stop() {
      stopping ??= (async () => {
        for (const entry of lifetimes) entry.cancel.abort();
        await Promise.allSettled(lifetimes.flatMap(({ drain }) => drain ? [deadline(drain(), AbortSignal.timeout(3000))] : []));
        const cleanupSignal = AbortSignal.timeout(3000);
        for (const { stop } of lifetimes.toReversed()) {
          if (stop) await deadline(Promise.resolve().then(stop), cleanupSignal).catch(() => undefined);
        }
      })();
      return stopping;
    },
  };
}

export type ServerToolRegistry = Pick<ReturnType<typeof createServerPluginRuntime>, 'hasTool' | 'declarations' | 'runTool'>;
