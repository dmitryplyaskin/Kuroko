import { readFrontendPluginPackage, type InstalledFrontendPlugin } from '@kuroko/contracts/frontendPlugin';
import { externalPluginDefinition } from './modules/externalPlugin';
import { isPluginPolicy, type PluginPolicy } from '@kuroko/contracts/pluginPolicy';
import type { ServerPluginCatalog, ServerPluginStatus } from '@kuroko/contracts/serverPlugin';
import { api } from './shared/http/api';
import { CodedError } from '@kuroko/contracts/errors';
import '@mantine/core/styles.css';
import '@fontsource-variable/onest';
import '@fontsource-variable/literata';
import './shared/styles/base.css';
import './shared/styles/controls.css';
import './shared/styles/page.css';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { fork, scopeBind } from 'effector';
import { Provider } from 'effector-react';
import { host, pluginDefinitions } from './app/host';
import { loadPlugins } from './modules/pluginLoader';
import { readDisabledPlugins } from './features/plugins/model';
import { createModuleRegistry } from './modules/registry';
import { startApplication } from './app/startApplication';
import { createWorkspaceModel } from './app/workspaceModel';
import { browserStorageChanged } from './shared/browser/preferences';
import { App } from './app/App';
import { NotificationAnnouncements } from './shared/notifications/notifications';
import { KurokoThemeProvider } from './shared/theme/theme';
import { i18n, isLocale } from './shared/i18n/i18n';
import type { PluginDefinition } from './modules/contracts';
import { readBrowserStorage } from './shared/browser/storage';

const AppNotifications = lazy(() => import('./shared/notifications/AppNotifications'));

const rootElement = document.getElementById('root');
if (!rootElement) throw new CodedError('app_root_missing');
const root: HTMLElement = rootElement;
const appRoot = createRoot(root);
let disposed = false;
let cleanup = () => {};
const pluginDisposers = new Map<string, () => void>();
function disposePlugins() {
  for (const dispose of pluginDisposers.values()) { try { dispose(); } catch (error) { console.error(error); } }
  pluginDisposers.clear();
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposed = true;
    cleanup();
    disposePlugins();
    appRoot.unmount();
  });
}

async function bootstrap() {
  let policy: PluginPolicy = { mode: 'disabled', allowlist: [] };
  try {
    const response: unknown = await api('/plugin-policy', { timeoutMs: 5000 });
    if (!isPluginPolicy(response)) throw new CodedError('plugin_policy_invalid');
    policy = response;
  } catch (error) { console.error('Plugin policy unavailable; external plugins disabled', error); }
  const scope = fork();
  const serverStatus = api<ServerPluginCatalog>('/server-plugins', { timeoutMs: 5000 })
    .then(({ plugins }) => new Map(plugins.map((plugin) => [plugin.id, plugin])), () => new Map<string, ServerPluginStatus>())
    .catch(() => new Map<string, ServerPluginStatus>());
  let installed: InstalledFrontendPlugin[] = [];
  try {
    const catalog = await api<{ plugins: unknown[] }>('/frontend-plugins', { timeoutMs: 5000 });
    if (!catalog || !Array.isArray(catalog.plugins)) throw new CodedError('plugin_catalog_invalid');
    installed = catalog.plugins.map((entry: unknown) => {
      if (!entry || typeof entry !== 'object') throw new CodedError('plugin_catalog_invalid');
      const item = entry as Record<string, unknown>;
      const plugin = readFrontendPluginPackage({ manifest: item.manifest, code: 'x' });
      if (!plugin || typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new CodedError('plugin_catalog_invalid');
      return { manifest: plugin.manifest, sha256: item.sha256, ...(item.managedByServer === true && { managedByServer: true as const }) };
    });
  } catch (error) { console.error('Plugin catalog unavailable; starting without external plugins', error); }
  const statuses = await serverStatus;
  const definitions: PluginDefinition[] = [...pluginDefinitions, ...installed.map((plugin) => externalPluginDefinition(plugin, scope, pluginDisposers))]
    .map((definition) => {
      const status = statuses.get(definition.id);
      const managed = definition.installed?.managedByServer ? definition.installed : undefined;
      if (!managed) return { ...definition, server: status };
      const server = status ?? { id: definition.id, source: 'external' as const, version: managed.manifest.version, state: 'blocked' as const };
      return { ...definition, server: server.state === 'active' && server.activeVersion !== managed.manifest.version ? { ...server, state: 'incompatible' } : server };
    });
  const frontendIds = new Set(definitions.map(({ id }) => id));
  for (const status of statuses.values()) {
    if (frontendIds.has(status.id)) continue;
    definitions.push({ id: status.id, source: status.source, name: { ru: status.id, en: status.id }, description: 'plugins.serverOnly',
      server: status, serverOnly: true, load: async () => { throw new Error('No frontend component'); } });
  }
  const plugins = await loadPlugins(definitions, {
    policy,
    disabledPluginIds: readDisabledPlugins(),
    forceDisabledPluginIds: import.meta.env.DEV && import.meta.env.VITE_DISABLE_CORE === '1' ? ['kuroko.core'] : [],
    validateExternal: (plugin, resolved) => { createModuleRegistry(host, [...resolved, plugin], policy); },
    disposeExternal: (id) => {
      try { pluginDisposers.get(id)?.(); } catch (error) { console.error(error); }
      pluginDisposers.delete(id);
    },
  });
  if (disposed) { disposePlugins(); return; }
  const registry = createModuleRegistry(host, plugins, policy);
  const workspace = createWorkspaceModel(registry);
  const syncHash = scopeBind(workspace.workspaceHashChanged, { scope });
  const syncStorage = scopeBind(browserStorageChanged, { scope });
  const handleHashChange = () => syncHash(window.location.hash);
  const handleStorage = (event: StorageEvent) => {
    if (event.storageArea === window.localStorage) {
      syncStorage({ key: event.key, value: event.newValue });
    }
  };

  window.addEventListener('hashchange', handleHashChange);
  window.addEventListener('storage', handleStorage);
  cleanup = () => {
    window.removeEventListener('hashchange', handleHashChange);
    window.removeEventListener('storage', handleStorage);
  };
  handleHashChange();
  startApplication(registry, scope);

  appRoot.render(
    <StrictMode>
      <Provider value={scope}>
        <KurokoThemeProvider>
          <App registry={registry} workspace={workspace} />
          <NotificationAnnouncements />
          <Suspense fallback={null}><AppNotifications /></Suspense>
        </KurokoThemeProvider>
      </Provider>
    </StrictMode>,
  );

}

void bootstrap().catch((error: unknown) => {
  if (disposed) return;
  cleanup();
  disposePlugins();
  appRoot.unmount();
  console.error('Application startup failed', error);
  const savedLocale = readBrowserStorage('kuroko-locale-v1');
  const { t } = i18n[isLocale(savedLocale) ? savedLocale : 'ru'];
  const message = document.createElement('p');
  message.setAttribute('role', 'alert');
  message.textContent = t('plugins.startupFailed');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = t('common.reloadPage');
  retry.addEventListener('click', () => window.location.reload());
  root.replaceChildren(message, retry);
});
