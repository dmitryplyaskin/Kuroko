import type { ServerPluginPackage } from '../../packages/contracts/src/serverPlugin';
import { fileURLToPath } from 'node:url';

const output = process.argv[2];
if (!output) throw new Error('Usage: bun examples/plugins/build-server-example.ts <output.json>');

async function bundle(name: string, target: 'bun' | 'browser') {
  const build = await Bun.build({ entrypoints: [fileURLToPath(new URL(name, import.meta.url))], target, format: 'esm' });
  return build.outputs[0]!.text();
}

const [server, frontend] = await Promise.all([bundle('./server-example.ts', 'bun'), bundle('./server-example-web.ts', 'browser')]);
const pkg: ServerPluginPackage = { manifest: {
  manifestVersion: 2, id: 'example.normalize', version: '1.0.0', host: '^1.0.0', author: 'Kuroko', dependencies: {},
  name: { ru: 'Нормализация пробелов', en: 'Normalize spaces' },
  description: { ru: 'Подготавливает черновики и добавляет инструмент обработки текста.', en: 'Prepares drafts and adds a text processing tool.' },
  capabilities: ['chat.input', 'model.tool', 'chat.saved', 'jobs'], server: { apiVersion: 1, dataVersion: 1 }, frontend: { apiVersion: 1 },
}, server, frontend };
await Bun.write(output, JSON.stringify(pkg, null, 2) + '\n');
