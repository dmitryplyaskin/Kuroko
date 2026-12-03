import type * as React from 'react';
import type { ActionIcon, Button, TextInput, Textarea, Switch, Select, Stack, Group, Alert, Modal } from '@mantine/core';
import type { PluginLocalizedText } from '@kuroko/contracts/frontendPlugin';
import type { User } from '@kuroko/contracts/auth';
import type { ChatMessage } from '@kuroko/contracts/chat';
import type { PluginUiSlot } from './uiSlots';

export type { FrontendPluginManifest, FrontendPluginPackage, PluginLocalizedText, LocalePack } from '@kuroko/contracts/frontendPlugin';
export { pluginUiSlots, type PluginUiSlot, type PluginUiSlotContexts, type PluginUiSlotName, type PluginUiSlotProps, type PluginUiSlotView } from './uiSlots';
export type FrontendPluginEvents = {
  'session.started': { user: User };
  'session.ended': undefined;
  'data.changed': { domain: 'chats' | 'realms' | 'personas' | 'agents' };
};
export type FrontendPluginHost = {
  react: typeof React;
  ui: { ActionIcon: typeof ActionIcon; Button: typeof Button; TextInput: typeof TextInput; Textarea: typeof Textarea; Switch: typeof Switch; Select: typeof Select; Stack: typeof Stack; Group: typeof Group; Alert: typeof Alert; Modal: typeof Modal };
  useLocale: () => 'ru' | 'en';
  useInterfaceLocale?: () => string;
  request: (path: string, options?: { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: object }) => Promise<unknown>;
  notify: (message: string) => void;
  on: <Event extends keyof FrontendPluginEvents>(event: Event, listener: (value: FrontendPluginEvents[Event]) => void) => () => void;
};
export type MessageActionContext = Readonly<{ text: string; chatId: string | null; messageId: number; role: ChatMessage['role'] }>;
export type MessageAction = { id: string; label: PluginLocalizedText; run: (context: MessageActionContext) => void | Promise<void> };
export type ChatActionSurface = 'chat' | 'history' | 'composer-menu';
export type ChatActionContext = Readonly<{ chatId: string; title: string; surface: ChatActionSurface }>;
export type ChatActionHandler =
  | { run: (context: ChatActionContext) => void | Promise<void>; View?: never }
  | { run?: never; View: React.ComponentType<{ context: ChatActionContext; close: () => void }> };
export type PluginChatAction = ChatActionHandler & { id: string; label: PluginLocalizedText; surfaces?: readonly ChatActionSurface[] };
export type PluginScreen = { id: string; title: PluginLocalizedText; View: React.ComponentType };
export type PluginSettingsTab = PluginScreen & { pluginOnly?: boolean };
export type PluginChatInput = { id: string; label: PluginLocalizedText; mode: 'manual' | 'manual-hidden' | 'automatic';
  Icon?: React.ComponentType<{ size: number; 'aria-hidden': true }> };
export type MessagePresentationControl = {
  placement: 'toolbar' | 'menu'; label: string; title?: string; icon: React.ReactNode; active: boolean;
  disabled: boolean; error?: string; run: () => void;
};
export type MessagePresentationProps = {
  chatId: string; message: ChatMessage; texts: readonly string[]; ready: boolean; active: boolean;
  render: (texts: readonly string[], control?: MessagePresentationControl) => React.ReactNode;
};
export type PluginMessagePresentation = { id: string; label?: PluginLocalizedText; View: React.ComponentType<MessagePresentationProps> };
export type FrontendPluginActivation = {
  actions?: MessageAction[];
  chatActions?: PluginChatAction[];
  slots?: PluginUiSlot[];
  screens?: PluginScreen[];
  settings?: PluginSettingsTab[];
  inputs?: PluginChatInput[];
  presentations?: PluginMessagePresentation[];
  dispose?: () => void;
};
export type ActivateFrontendPlugin = (host: FrontendPluginHost) => FrontendPluginActivation | Promise<FrontendPluginActivation>;
