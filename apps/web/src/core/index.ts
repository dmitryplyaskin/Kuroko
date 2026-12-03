import { agentsModule } from '../features/agents/module';
import { chatModule } from '../features/chat/module';
import { connectionModule } from '../features/connection/module';
import { copyMessageTextModule } from '../features/copyMessageText/module';
import { embeddingsModule } from '../features/embeddings/module';
import { homeModule } from '../features/home/module';
import { instructionsModule } from '../features/instructions/module';
import { personasModule } from '../features/personas/module';
import { realmsModule } from '../features/realms/module';
import { appearanceModule } from '../features/settings/appearanceModule';
import { settingsModule } from '../features/settings/module';
import { toolsModule } from '../features/tools/module';
import { updatesModule, updatesRoute } from '../features/updates/module';
import { workersModule } from '../features/workers/module';
import type { WebPlugin } from '../modules/contracts';

export const corePlugin = {
  id: 'kuroko.core',
  name: 'plugins.coreName',
  description: 'plugins.coreDescription',
  modules: [homeModule, realmsModule, personasModule, chatModule, instructionsModule, toolsModule, agentsModule, copyMessageTextModule, settingsModule,
    appearanceModule, connectionModule, embeddingsModule, updatesModule, workersModule],
  routeAliases: [
    { route: '#scenes', screen: 'kuroko.home.index' },
    { route: '#settings/connection', screen: 'kuroko.settings.index', settingsTab: 'connection' },
    { route: '#settings/embeddings', screen: 'kuroko.settings.index', settingsTab: 'embeddings' },
    { route: updatesRoute, screen: 'kuroko.settings.index', settingsTab: 'updates' },
    { route: '#settings/workers', screen: 'kuroko.workers.index' },
    { route: '#appearance', screen: 'kuroko.settings.index' },
    { route: '#secrets', screen: 'kuroko.settings.index', settingsTab: 'connection' },
  ],
} satisfies WebPlugin;
