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
import { readBrowserStorage } from './shared/browser/storage';

const AppNotifications = lazy(() => import('./shared/notifications/AppNotifications'));

const rootElement = document.getElementById('root');
if (!rootElement) throw new CodedError('app_root_missing');
const root: HTMLElement = rootElement;
const appRoot = createRoot(root);
let disposed = false;
let cleanup = () => {};

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    disposed = true;
    cleanup();
    appRoot.unmount();
  });
}

async function bootstrap() {
  const plugins = await loadPlugins(pluginDefinitions, {
    disabledPluginIds: readDisabledPlugins(),
    forceDisabledPluginIds: import.meta.env.DEV && import.meta.env.VITE_DISABLE_CORE === '1' ? ['kuroko.core'] : [],
  });
  if (disposed) return;
  const registry = createModuleRegistry(host, plugins);
  const workspace = createWorkspaceModel(registry);
  const scope = fork();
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
