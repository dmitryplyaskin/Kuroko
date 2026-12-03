import type { WebModule } from '../../modules/contracts';

export const updatesModule = {
  id: 'kuroko.updates',
  contributions: [{
    kind: 'settings.tab', id: 'kuroko.updates.settings', key: 'updates', label: 'updates.label',
    icon: 'history', order: 50, loadingLabel: 'updates.loading',
  }],
  views: { 'kuroko.updates.settings': () => import('./UpdatesSettings') },
} satisfies WebModule;
