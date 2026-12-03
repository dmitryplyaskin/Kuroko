import type { ComponentType } from 'react';
import type { ChatActivityEntry } from '@kuroko/contracts/chat';
import type { Provider } from '@kuroko/contracts/connectionSettings';
import type { PluginLocalizedText } from '@kuroko/contracts/frontendPlugin';
import type { InstructionSection } from '@kuroko/contracts/instructions';
import type { ToolId } from '@kuroko/contracts/tools';
import type { WorkerType } from '@kuroko/contracts/workers';
import type { EmbeddingProvider } from '@kuroko/contracts/worldSearchSettings';

type LibraryEntity = 'chat' | 'realm' | 'persona' | 'agent';
type WorkspaceContext = { screenId: string; route: `#${string}` };
type ChatContext = { chatId: string; title: string; realmId: string | null; locked: boolean };
type HomeContext = { latestChatId: string | null };
type ComposerContext = { chatId: string; draftLength: number; canAppend: boolean; appendText: (text: string) => void };
type MessageContext = { chatId: string; messageId: number; role: 'user' | 'assistant'; text: string; ready: boolean };
type LibraryItemContext = { entity: LibraryEntity; id: string; title: string };
type LibraryEditorContext = { entity: Exclude<LibraryEntity, 'chat'>; id: string | null; title: string; dirty: boolean; busy: boolean };

export type PluginUiSlotContexts = {
  'guest.footer': { mode: 'sign-in' | 'register' };
  'workspace.sidebar': WorkspaceContext;
  'workspace.profile': { userId: number };
  'workspace.page.top': WorkspaceContext;
  'workspace.page': WorkspaceContext;
  'home.feature.actions': HomeContext;
  'home.widgets': HomeContext;
  'home.sidebar.widgets': HomeContext;
  'chat.banner': ChatContext;
  'chat.header.actions': ChatContext;
  'chat.status.details': { chatId: string; realmId: string | null; severity: 'ok' | 'warning' | 'error'; checking: boolean };
  'chat.tabs': ChatContext;
  'chat.composer': ComposerContext;
  'chat.composer.actions': ComposerContext;
  'chat.composer.footer': ComposerContext;
  'chat.message.toolbar': MessageContext & { locked: boolean };
  'chat.message.footer': MessageContext;
  'chat.log.toolbar': { chatId: string; turnCount: number };
  'chat.log.details': { chatId: string; agentKey: string | null; turnId: number; rowKey: string;
    kind: Exclude<ChatActivityEntry['kind'], 'agent'> | MessageContext['role']; pending: boolean };
  'library.toolbar': { entity: LibraryEntity; total: number | null; filtered: boolean };
  'library.item': LibraryItemContext;
  'library.item.actions': LibraryItemContext;
  'library.editor': LibraryEditorContext;
  'library.editor.actions': LibraryEditorContext;
  'instructions.panel': { presetId: string | null; realmId: string | null; dirty: boolean };
  'instructions.section': { presetId: string | null; sectionId: string; kind: InstructionSection['type']; title: string; enabled: boolean };
  'tools.panel': { presetId: string | null; enabledCount: number };
  'tools.item': { toolId: ToolId; enabled: boolean };
  'workers.panel': { mode: 'list' | 'editor'; workerId: string | null };
  'workers.item': { workerId: string; type: WorkerType; enabled: boolean };
  'settings.panel': { tabKey: string; pluginId: string | null };
  'settings.connection': { presetId: string | null; provider: Provider; model: string; dirty: boolean };
  'settings.embeddings': { presetId: string | null; provider: EmbeddingProvider; model: string; enabled: boolean };
  'plugins.toolbar': { visibleCount: number; totalCount: number; installationEnabled: boolean };
};

export type PluginUiSlotName = keyof PluginUiSlotContexts;
export type PluginUiSlotProps<Name extends PluginUiSlotName> = { context: Readonly<PluginUiSlotContexts[Name]> };
export type PluginUiSlotView<Name extends PluginUiSlotName> = { View: ComponentType<PluginUiSlotProps<Name>> } &
  (Name extends 'chat.tabs' ? { title: PluginLocalizedText } : { title?: never });

export type PluginUiSlot = {
  [Name in PluginUiSlotName]: PluginUiSlotView<Name> & { slot: Name; id: string; order?: number };
}[PluginUiSlotName];

export const pluginUiSlots = {
  'guest.footer': true,
  'workspace.sidebar': true,
  'workspace.profile': true,
  'workspace.page.top': true,
  'workspace.page': true,
  'home.feature.actions': true,
  'home.widgets': true,
  'home.sidebar.widgets': true,
  'chat.banner': true,
  'chat.header.actions': true,
  'chat.status.details': true,
  'chat.tabs': true,
  'chat.composer': true,
  'chat.composer.actions': true,
  'chat.composer.footer': true,
  'chat.message.toolbar': true,
  'chat.message.footer': true,
  'chat.log.toolbar': true,
  'chat.log.details': true,
  'library.toolbar': true,
  'library.item': true,
  'library.item.actions': true,
  'library.editor': true,
  'library.editor.actions': true,
  'instructions.panel': true,
  'instructions.section': true,
  'tools.panel': true,
  'tools.item': true,
  'workers.panel': true,
  'workers.item': true,
  'settings.panel': true,
  'settings.connection': true,
  'settings.embeddings': true,
  'plugins.toolbar': true,
} as const satisfies Record<PluginUiSlotName, true>;
