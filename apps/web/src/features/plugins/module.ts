import type { WebModule } from '../../modules/contracts';

export const pluginsModule = {
  id: 'kuroko.plugins',
  contributions: [{
    kind: 'workspace.screen', id: 'kuroko.plugins.index', route: '#plugins',
    label: 'plugins.label', icon: 'plug', order: 90, loadingLabel: 'plugins.loading',
  }],
  views: { 'kuroko.plugins.index': () => import('./Plugins') },
} satisfies WebModule;
