import type { WebModule, WebPlugin } from '../../modules/contracts';
import type { MessageAction } from '../../features/chat/messageActions';
import { notify } from '../../shared/notifications/notifications';

const meowAction: MessageAction = {
  kind: 'chat.message.actions',
  id: 'example.meow.action',
  label: 'plugins.meowAction',
  order: 100,
  run() { notify({ tone: 'info', message: 'plugins.meowMessage' }); },
};

const meowModule = {
  id: 'example.meow.module',
  contributions: [meowAction],
} satisfies WebModule;

export const meowPlugin = {
  id: 'example.meow',
  name: 'plugins.meowName',
  description: 'plugins.meowDescription',
  modules: [meowModule],
} satisfies WebPlugin;
