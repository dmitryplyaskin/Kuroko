import type { WebModule } from '../../modules/contracts';
import { $sceneInstructionDirty } from './model';

export const workersModule = {
  id: 'kuroko.workers',
  hasUnsavedChanges: $sceneInstructionDirty,
  contributions: [{
    kind: 'workspace.screen', id: 'kuroko.workers.index', route: '#workers', label: 'workers.label',
    icon: 'tools', order: 28, loadingLabel: 'workers.loading',
  }],
  views: { 'kuroko.workers.index': () => import('./Workers') },
} satisfies WebModule;
