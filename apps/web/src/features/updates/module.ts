import type { WebModule } from '../../modules/contracts';
import { updatesInitialized } from './model';

export const updatesRoute = '#settings/updates';

export const updatesModule = {
  id: 'kuroko.updates',
  initialize: updatesInitialized,
  contributions: [{
    kind: 'settings.tab', id: 'kuroko.updates.settings', key: 'updates', label: 'updates.label',
    icon: 'history', order: 50, loadingLabel: 'updates.loading',
  }],
  views: { 'kuroko.updates.settings': () => import('./UpdatesSettings') },
} satisfies WebModule;
