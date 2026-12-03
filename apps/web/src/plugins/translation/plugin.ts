import { translationInputTransform } from '@kuroko/contracts/translation';
import { Languages } from 'lucide-react';
import type { WebPlugin } from '../../modules/contracts';
import { TranslationMessage } from './TranslationMessage';
import { $translationDirty, $translationInputMode, $translationRevision, translationInitialized } from './model';

const settingsId = 'kuroko.translation.settings';
export const translationPlugin = {
  id: 'kuroko.translation', name: 'translation.name', description: 'translation.description',
  modules: [{
    id: 'kuroko.translation.module',
    initialize: translationInitialized,
    hasUnsavedChanges: $translationDirty,
    contributions: [
      { kind: 'settings.tab', id: settingsId, key: 'translation', label: 'translation.name', order: 25, pluginOnly: true },
      { kind: 'chat.message.presentation', id: 'kuroko.translation.presentation', order: 10, label: 'translation.name', View: TranslationMessage },
      { kind: 'chat.composer.input', id: translationInputTransform, order: 10, label: 'translation.draft', mode: $translationInputMode, revision: $translationRevision, Icon: Languages },
    ],
    views: { [settingsId]: () => import('./TranslationSettings') },
  }],
} satisfies WebPlugin;
