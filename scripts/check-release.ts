import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const serverPath = resolve('dist/server.js');
const requireFromBuild = createRequire(serverPath);
requireFromBuild('@zvec/zvec');

const host = '127.0.0.1';
const listener = Bun.serve({ hostname: host, port: 0, fetch: () => new Response() });
const port = String(listener.port);
await listener.stop(true);

const dataDir = mkdtempSync(join(tmpdir(), 'kuroko-release-'));
const server = Bun.spawn([process.execPath, serverPath, '--serve-web'], {
  env: { ...process.env, NODE_ENV: 'production', HOST: host, PORT: port, DATA_DIR: dataDir },
  stdout: 'inherit',
  stderr: 'inherit',
});

try {
  const origin = `http://${host}:${port}`;
  const deadline = Date.now() + 30_000;
  while (true) {
    if (server.exitCode !== null) throw new Error(`Server exited with code ${server.exitCode}`);
    const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (health?.ok && (await health.json()).status === 'ok') break;
    if (Date.now() >= deadline) throw new Error('The packaged API did not pass its health check');
    await Bun.sleep(200);
  }

  const web = await fetch(origin, { signal: AbortSignal.timeout(5000) });
  if (!web.ok || !(await web.text()).includes('id="root"')) {
    throw new Error('The packaged server did not serve the frontend');
  }
  console.log('The packaged API, frontend and Zvec binding work.');
} finally {
  server.kill('SIGKILL');
  await server.exited;
  rmSync(dataDir, { recursive: true, force: true });
}
