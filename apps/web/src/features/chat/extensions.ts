import { useMemo, type ReactNode, type ComponentType } from 'react';
import { useUnit } from 'effector-react';
import type { Store } from 'effector';
import type { ChatMessage } from '@kuroko/contracts/chat';
import { useModuleExtensions } from '../../modules/ModuleExtensions';

export type ChatInputMode = 'loading' | 'manual' | 'manual-hidden' | 'automatic' | 'unavailable';
export type MessagePresentationControl = {
  placement: 'toolbar' | 'menu';
  label: string;
  title?: string;
  icon: ReactNode;
  active: boolean;
  disabled: boolean;
  error?: string;
  run: () => void;
};
export type MessagePresentationProps = {
  chatId: string;
  message: ChatMessage;
  texts: readonly string[];
  ready: boolean;
  active: boolean;
  render: (texts: readonly string[], control?: MessagePresentationControl) => ReactNode;
};

declare module '../../modules/contracts' {
  interface ExtensionContributions {
    'chat.composer.input': { label: import('../../modules/contracts').PluginText; mode: Store<ChatInputMode>;
      Icon: ComponentType<{ size: number; 'aria-hidden': true }> };
    'chat.message.presentation': { View: ComponentType<MessagePresentationProps> };
  }
}

export function useChatInputTransforms() {
  const contributions = useModuleExtensions('chat.composer.input');
  const stores = useMemo(() => contributions.map(({ mode }) => mode), [contributions]);
  const modes = useUnit(stores);
  const automatic = contributions.find((_, index) => modes[index] === 'automatic');
  const manual = contributions.filter((_, index) => modes[index] === 'manual' || modes[index] === 'manual-hidden' || modes[index] === 'automatic');
  const preview = contributions.find((_, index) => modes[index] === 'manual');
  return { automatic, manual, preview, loading: modes.includes('loading'), unavailable: modes.includes('unavailable') };
}
