import type { ChatActionHandler, ChatActionSurface } from '@kuroko/plugin-sdk';
import type { ExtensionContribution } from '../../modules/contracts';

declare module '../../modules/contracts' {
  interface ExtensionContributions {
    'chat.actions': ChatActionHandler & { label: PluginText; surfaces?: readonly ChatActionSurface[] };
  }
}

export type ChatAction = ExtensionContribution<'chat.actions'>;
