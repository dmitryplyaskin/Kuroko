import { CodedError } from '@kuroko/contracts/errors';
import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createApp } from './app';
import { readWorldSearchServices } from './realms/semantic/config';
import { openDatabase } from './storage/database';
import { readPluginPolicy, readServerPluginPolicy } from './plugins/policy';
import { inspectServerPlugin, runServerPluginCommand } from './plugins/cli';
import { isPluginId } from '@kuroko/contracts/pluginPolicy';
import { loadVaultKey } from './storage/vaultKey';

const pluginPolicy = readPluginPolicy(process.env);
const serverPluginPolicy = readServerPluginPolicy(process.env);
const disabledBuiltins = (process.env.KUROKO_DISABLED_SERVER_PLUGINS ?? '').split(',').map((id) => id.trim()).filter(Boolean);
if (!disabledBuiltins.every(isPluginId)) throw new CodedError('config_plugin_allowlist_invalid', { variable: 'KUROKO_DISABLED_SERVER_PLUGINS' });
const command = process.argv[2] === 'plugins' ? process.argv.slice(3) : undefined;
if (command?.[0] === 'inspect') {
  try { console.log(JSON.stringify(await inspectServerPlugin(command[1]), null, 2)); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Could not inspect package'); process.exit(1); }
  process.exit(0);
}
const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new CodedError('config_port_invalid', { variable: 'PORT', min: 1, max: 65535 });
}

const host = process.env.HOST || '127.0.0.1';
const secureCookie = process.env.COOKIE_SECURE === '1';
const webDir = process.argv.includes('--serve-web') ? join(import.meta.dir, 'web') : undefined;
if (webDir && !(await Bun.file(join(webDir, 'index.html')).exists())) {
  throw new CodedError('web_build_missing', { webDir });
}

const dataDir = resolve(process.env.DATA_DIR || 'data');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
if (webDir) {
  const dataFromWebDir = relative(realpathSync(webDir), realpathSync(dataDir));
  if (dataFromWebDir !== '..' && !dataFromWebDir.startsWith(`..${sep}`) && !isAbsolute(dataFromWebDir)) {
    throw new CodedError('config_data_dir_public', { variable: 'DATA_DIR' });
  }
}
const dbPath = join(dataDir, 'kuroko.sqlite');
const vaultKey = loadVaultKey(dataDir, dbPath, process.env.VAULT_KEY);
const db = openDatabase(dbPath, vaultKey);
if (command) {
  try { console.log(JSON.stringify(await runServerPluginCommand(db, serverPluginPolicy, command), null, 2)); }
  catch (error) { console.error(error instanceof Error ? error.message : 'Plugin command failed'); process.exitCode = 1; }
  finally { db.close(); }
  process.exit(process.exitCode ?? 0);
}
const shutdown = new AbortController();

const app = createApp({ db, vaultKey, secureCookie, pluginPolicy, trustProxy: process.env.TRUST_PROXY, webDir,
  tokenizerCacheDir: join(dataDir, 'tokenizers'),
  sceneWorkerSignal: shutdown.signal,
  worldSearch: { services: readWorldSearchServices(process.env, dataDir), signal: shutdown.signal },
  serverPlugins: { policy: serverPluginPolicy, artifactDir: join(dataDir, 'server-plugins'), backupDir: join(dataDir, 'plugin-backups'),
    disabledBuiltins, shutdown: shutdown.signal },
});
await app.serverPlugins.ready;
const server = app.listen(port, host, (error) => {
  if (error) {
    console.error('server_listen_failed', error);
    process.exit(1);
  }

  const displayHost = host.includes(':') ? `[${host}]` : host;
  console.log('server_listening', { mode: webDir ? 'app' : 'api', url: `http://${displayHost}:${port}` });

  if (webDir && process.argv.includes('--open') && process.env.BROWSER !== 'none') {
    const browserHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '[::1]' : displayHost;
    const url = `http://${browserHost}:${port}`;
    const command = process.platform === 'win32' ? 'rundll32.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
    const opener = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    opener.once('error', (error) => console.warn('browser_open_failed', { url, error }));
    opener.once('exit', (code) => {
      if (code) console.warn('browser_open_failed', { url, code });
    });
    opener.unref();
  }
});
async function stop() {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  const drained = new Promise<void>((resolve) => server.close(() => resolve()));
  const forceClose = setTimeout(() => server.closeAllConnections(), 5000);
  forceClose.unref();
  await Promise.allSettled([app.serverPlugins.stop(), drained]);
  clearTimeout(forceClose);
  db.close();
}
process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });
