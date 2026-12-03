import { useMemo, type ComponentType } from 'react';
import { useUnit } from 'effector-react';
import { createStore, type Store } from 'effector';
import type { MessagePresentationProps } from '@kuroko/plugin-sdk';
import { useModuleExtensions } from '../../modules/ModuleExtensions';

export type ChatInputMode = 'loading' | 'manual' | 'manual-hidden' | 'automatic' | 'unavailable';
export type ChatInputSelection = { id: string; transformRevision?: number };
export type { MessagePresentationControl, MessagePresentationProps } from '@kuroko/plugin-sdk';

export const defaultMessagePresentation = 'default';
export const originalMessagePresentation = 'original';

declare module '../../modules/contracts' {
  interface ExtensionContributions {
    'chat.composer.input': { label: import('../../modules/contracts').PluginText; mode: Store<ChatInputMode>; revision?: Store<number | undefined>;
      Icon: ComponentType<{ size: number; 'aria-hidden': true }> };
    'chat.message.presentation': { View: ComponentType<MessagePresentationProps>; label?: PluginText };
  }
}

const noRevision = createStore<number | undefined>(undefined, { skipVoid: false });

export function useChatInputTransforms() {
  const contributions = useModuleExtensions('chat.composer.input');
  const stores = useMemo(() => contributions.map(({ mode }) => mode), [contributions]);
  const modes = useUnit(stores);
  const revisionStores = useMemo(() => contributions.map(({ revision }) => revision ?? noRevision), [contributions]);
  const revisions = useUnit(revisionStores);
  return useMemo(() => {
    const choices = contributions.map((item, index) => ({ ...item, transformRevision: revisions[index] }));
    const automatic = choices.find((_, index) => modes[index] === 'automatic');
    const manual = choices.filter((_, index) => modes[index] === 'manual' || modes[index] === 'manual-hidden' || modes[index] === 'automatic');
    const preview = choices.find((_, index) => modes[index] === 'manual');
    return { automatic, manual, preview, loading: !manual.length && modes.includes('loading'), unavailable: !manual.length && modes.includes('unavailable') };
  }, [contributions, modes, revisions]);
}
