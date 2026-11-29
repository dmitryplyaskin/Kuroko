import type { WebModule } from '../../modules/contracts';

export const embeddingsModule = {
  id: 'kuroko.embeddings',
  contributions: [{
    kind: 'settings.tab', id: 'kuroko.embeddings.preferences', key: 'embeddings', label: 'embeddings.label',
    description: 'embeddings.description', icon: 'tools', order: 40, loadingLabel: 'embeddings.loading',
  }],
  views: { 'kuroko.embeddings.preferences': () => import('./EmbeddingsSettings') },
} satisfies WebModule;
