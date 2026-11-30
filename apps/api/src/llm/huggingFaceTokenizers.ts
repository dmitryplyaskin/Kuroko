import { Tokenizer } from '@huggingface/tokenizers';
import { isTokenizerRepo } from '@kuroko/contracts/connectionSettings';
import { createHash } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { renderModelChatTemplate } from '../instructions/promptTemplate';
import { record } from './json';
import { readResponseText } from './providerResponse';

type ChatInput = { messages: unknown[]; tools?: unknown[] };
type Files = { tokenizer: unknown; config: unknown; template?: string };
type Counter = {
  countChat: (input: ChatInput) => number;
  countText: (text: string) => number;
};
const tokenizerByteLimit = 24 * 1024 * 1024;
const templateByteLimit = 128 * 1024;
const cacheSize = 6;

export function createHuggingFaceTokenizers(cacheDir?: string) {
  const cached = new Map<string, Promise<Counter | undefined>>();
  let loading = 0;

  return (repo: string) => {
    const existing = cached.get(repo);
    if (existing) {
      cached.delete(repo);
      cached.set(repo, existing);
      return existing;
    }
    if (!isTokenizerRepo(repo) || loading >= 2) return Promise.resolve(undefined);
    loading++;
    const pending = load(repo, cacheDir).catch(() => undefined).then((counter) => {
      loading--;
      if (!counter && cached.get(repo) === pending) cached.delete(repo);
      return counter;
    });
    cached.set(repo, pending);
    if (cached.size > cacheSize) cached.delete(cached.keys().next().value!);
    return pending;
  };
}

async function load(repo: string, cacheDir?: string) {
  const path = cacheDir && join(cacheDir, createHash('sha256').update(repo).digest('hex') + '.json');
  if (path) {
    try {
      const file = Bun.file(path);
      if (await file.exists() && file.size <= tokenizerByteLimit + templateByteLimit * 3) return createCounter(await file.json());
    } catch {
      // Retry files left unreadable by a previously interrupted download or library update.
    }
  }

  const signal = AbortSignal.timeout(22_000);
  const [tokenizer, config] = await Promise.all([
    download(repo, 'tokenizer.json', tokenizerByteLimit, signal).then(JSON.parse),
    download(repo, 'tokenizer_config.json', templateByteLimit, signal).then(JSON.parse),
  ]);
  const files: Files = { tokenizer, config };
  if (!record(config)?.chat_template) files.template = await download(repo, 'chat_template.jinja', templateByteLimit, signal);
  const counter = createCounter(files);
  if (path && cacheDir) await writeCache(cacheDir, path, files);
  return counter;
}

function createCounter({ tokenizer: model, config, template: standalone }: Files): Counter {
  const settings = record(config);
  const modelTokenizer = record(model);
  const embedded = settings?.chat_template;
  const template = typeof embedded === 'string' ? embedded : standalone;
  if (!settings || !modelTokenizer || !template || Buffer.byteLength(template) > templateByteLimit) throw new Error('Unsupported tokenizer');
  const tokenizer = new Tokenizer(modelTokenizer as ConstructorParameters<typeof Tokenizer>[0], settings);
  const countText = (text: string) => tokenizer.encode(text, { add_special_tokens: false }).ids.length;
  const countChat = ({ messages, tools }: ChatInput) => {
    const prompt = renderModelChatTemplate(template, {
      messages, tools: tools ?? [], add_generation_prompt: true, bos_token: settings.bos_token ?? '',
      eos_token: settings.eos_token ?? '',
    });
    if (Buffer.byteLength(prompt) > 4 * 1024 * 1024) throw new Error('Token count input too large');
    return countText(prompt);
  };
  return { countText, countChat };
}

async function download(repo: string, name: string, limit: number, signal: AbortSignal) {
  let url = new URL(`https://huggingface.co/${repo}/resolve/main/${name}`);
  for (let redirects = 0; redirects <= 4; redirects++) {
    const host = url.hostname;
    if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      !(host === 'huggingface.co' || host.endsWith('.hf.co'))) throw new Error('Invalid tokenizer asset URL');
    const response = await fetch(url, { redirect: 'manual', signal });
    if (response.ok) return readResponseText(response, signal, limit);
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) break;
    url = new URL(location, url);
  }
  throw new Error('Tokenizer asset unavailable');
}

async function writeCache(dir: string, path: string, files: Files) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await Bun.write(temporary, JSON.stringify(files));
    await rename(temporary, path);
  } catch {
    // A read-only data directory still permits counting during this process.
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
