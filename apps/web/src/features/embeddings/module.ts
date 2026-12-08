import type { WebModule } from '../../modules/contracts';
import { $embeddingDirty } from './model';

export const embeddingsModule = {
  id: 'kuroko.embeddings',
  hasUnsavedChanges: $embeddingDirty,
  contributions: [{
    kind: 'settings.tab', id: 'kuroko.embeddings.preferences', key: 'embeddings', label: 'embeddings.label',
    description: 'embeddings.description', icon: 'tools', order: 40, loadingLabel: 'embeddings.loading',
  }],
  views: { 'kuroko.embeddings.preferences': () => import('./EmbeddingsSettings') },
} satisfies WebModule;
