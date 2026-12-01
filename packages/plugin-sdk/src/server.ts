import type { SavedChat } from '@kuroko/contracts/chat';
import type { JsonObject, JsonValue, LlmTool } from '@kuroko/contracts/llm';

export type { ServerPluginManifest, ServerPluginPackage } from '@kuroko/contracts/serverPlugin';

export type PluginValues = {
  get(key: string): JsonValue | undefined;
  set(key: string, value: JsonValue): void;
  remove(key: string): void;
};

export type PluginAccountData = PluginValues & {
  secrets: { get(key: string): string | undefined; set(key: string, value: string): void; remove(key: string): void };
};

export type PluginAccountContext = {
  userId: number; data: PluginAccountData; signal: AbortSignal;
  findChat(id: string): SavedChat | null;
  renderChatTemplate(chatId: string, template: string, variables?: Record<string, JsonValue>): string;
  enqueue(job: string, payload: JsonValue): void;
};

export type PluginInput = {
  id: string;
  revision?(context: PluginAccountContext): number;
  run(context: PluginAccountContext & { chat: SavedChat; text: string }): string | Promise<string>;
};

export type PluginRoute = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  run(context: PluginAccountContext & { params: Record<string, string>; body: unknown }): PluginResponse | Promise<PluginResponse>;
};

export type PluginResponse = { status?: number; body?: JsonValue };
export type PluginTool = {
  declaration: LlmTool;
  available?(context: PluginAccountContext): boolean;
  run(args: JsonObject, context: PluginAccountContext & { chatId?: string }):
    { result: JsonValue; modelResult?: JsonValue; isError?: true } |
    Promise<{ result: JsonValue; modelResult?: JsonValue; isError?: true }>;
};

export type ServerPluginHost = {
  signal: AbortSignal;
  data: PluginValues;
};

export type ServerPluginActivation = {
  routes?: readonly PluginRoute[];
  inputs?: readonly PluginInput[];
  tools?: readonly PluginTool[];
  onChatSaved?(context: PluginAccountContext & { chatId: string; revision: number }): void | Promise<void>;
  jobs?: Readonly<Record<string, (payload: JsonValue, context: PluginAccountContext) => void | Promise<void>>>;
  stop?(): void | Promise<void>;
};

export type PluginMigrationData = PluginValues & { accountIds(): number[]; account(userId: number): PluginAccountData };
export type ServerPluginMigration = { version: number; run(data: PluginMigrationData): void };
export type ActivateServerPlugin = (host: ServerPluginHost) => ServerPluginActivation;
