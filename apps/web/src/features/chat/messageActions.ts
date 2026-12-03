import type { MessageActionContext } from '@kuroko/plugin-sdk';
import type { ExtensionContribution } from '../../modules/contracts';

declare module '../../modules/contracts' {
  interface ExtensionContributions {
    'chat.message.actions': {
      label: PluginText;
      placement?: 'copy';
      isVisible?: (message: MessageActionContext) => boolean;
      run: (message: MessageActionContext) => void | Promise<void>;
    };
  }
}

export type MessageAction = ExtensionContribution<'chat.message.actions'>;
