import type { ComponentType } from 'react';
import type { PluginLocalizedText } from '@kuroko/contracts/frontendPlugin';

type LibraryEntity = 'chat' | 'realm' | 'persona' | 'agent';
type WorkspaceContext = { screenId: string; route: `#${string}` };
type ChatContext = { chatId: string; title: string; realmId: string | null; locked: boolean };
type HomeContext = { latestChatId: string | null };
type ComposerContext = { chatId: string; draftLength: number; canAppend: boolean; appendText: (text: string) => void };

export type PluginUiSlotContexts = {
  'workspace.sidebar': WorkspaceContext;
  'workspace.page': WorkspaceContext;
  'home.feature.actions': HomeContext;
  'home.widgets': HomeContext;
  'chat.banner': ChatContext;
  'chat.header.actions': ChatContext;
  'chat.tabs': ChatContext;
  'chat.composer': ComposerContext;
  'chat.composer.actions': ComposerContext;
  'chat.composer.footer': ComposerContext;
  'chat.message.footer': { chatId: string; messageId: number; role: 'user' | 'assistant'; text: string; ready: boolean };
  'chat.log.toolbar': { chatId: string; turnCount: number };
  'library.toolbar': { entity: LibraryEntity; total: number | null; filtered: boolean };
  'library.item': { entity: LibraryEntity; id: string; title: string };
  'library.editor': { entity: Exclude<LibraryEntity, 'chat'>; id: string | null; title: string; dirty: boolean; busy: boolean };
  'instructions.panel': { presetId: string | null; realmId: string | null; dirty: boolean };
  'tools.panel': { presetId: string | null; enabledCount: number };
  'workers.panel': { mode: 'list' | 'editor'; workerId: string | null };
  'settings.panel': { tabKey: string; pluginId: string | null };
};

export type PluginUiSlotName = keyof PluginUiSlotContexts;
export type PluginUiSlotProps<Name extends PluginUiSlotName> = { context: Readonly<PluginUiSlotContexts[Name]> };
export type PluginUiSlotView<Name extends PluginUiSlotName> = { View: ComponentType<PluginUiSlotProps<Name>> } &
  (Name extends 'chat.tabs' ? { title: PluginLocalizedText } : { title?: never });

export type PluginUiSlot = {
  [Name in PluginUiSlotName]: PluginUiSlotView<Name> & { slot: Name; id: string; order?: number };
}[PluginUiSlotName];

export const pluginUiSlots = {
  'workspace.sidebar': true,
  'workspace.page': true,
  'home.feature.actions': true,
  'home.widgets': true,
  'chat.banner': true,
  'chat.header.actions': true,
  'chat.tabs': true,
  'chat.composer': true,
  'chat.composer.actions': true,
  'chat.composer.footer': true,
  'chat.message.footer': true,
  'chat.log.toolbar': true,
  'library.toolbar': true,
  'library.item': true,
  'library.editor': true,
  'instructions.panel': true,
  'tools.panel': true,
  'workers.panel': true,
  'settings.panel': true,
} as const satisfies Record<PluginUiSlotName, true>;
