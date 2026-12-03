import { getCode, Translator } from 'google-translate-api-x';
import { parse, postprocess, preprocess } from 'micromark';
import type { TranslationProfile } from '@kuroko/contracts/translation';
import { ChatInputError } from '../../chat/chatInputTransforms';
import type { createLlmService } from '../../llm/llmService';
import { LlmError } from '../../llm/llmErrors';

export const translationTextLimit = 24_000;
export const translationBlockLimit = 80;
const chunkLimit = 3500;
const protectedText = /(!?\[[^\]\n]*\]\([^\n]*?\)|https?:\/\/[^\s<>]+|\{\{[^{}\n]+\}\})/g;
const protectedMarkdown = new Set(['codeText', 'codeFenced', 'codeIndented', 'link', 'image']);

function splitProtectedText(text: string): string[] {
  const events = postprocess(parse().document().write(preprocess()(text, undefined, true)));
  const segments: string[] = [];
  let offset = 0;
  // Micromark strips an initial BOM before counting offsets.
  const bom = text.startsWith('\uFEFF') ? 1 : 0;
  for (const [event, token] of events) {
    if (event !== 'enter' || !protectedMarkdown.has(token.type)) continue;
    const start = token.start.offset + bom;
    if (start < offset) continue;
    const end = token.end.offset + bom;
    segments.push(...text.slice(offset, start).split(protectedText), text.slice(start, end));
    offset = end;
  }
  segments.push(...text.slice(offset).split(protectedText));
  return segments;
}

function splitText(text: string): string[] {
  const parts: string[] = [];
  while (text.length > chunkLimit) {
    const prefix = text.slice(0, chunkLimit);
    const separator = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf(' '));
    const end = separator >= chunkLimit / 2 ? separator : prefix.toWellFormed() === prefix ? prefix.length : prefix.length - 1;
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  parts.push(text);
  return parts;
}

const language = (target: string) => target.split('-')[0]!.toLowerCase();
type TranslationOptions = { key?: string; libreUrl?: URL; systemPrompt?: string };

function decodeEntities(text: string) {
  return text.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);/gi, (entity) => {
    const name = entity.slice(1, -1);
    if (name.startsWith('#')) {
      const hex = name[1]?.toLowerCase() === 'x';
      const point = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
      return point > 0 && point <= 0x10ffff && (point < 0xd800 || point > 0xdfff) ? String.fromCodePoint(point) : entity;
    }
    return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[name] ?? entity;
  });
}

async function post(url: string | URL, body: object, signal: AbortSignal, authorization?: string): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(authorization && { Authorization: authorization }) },
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429) throw new ChatInputError('provider_rate_limit', 429);
    if (response.status === 401 || response.status === 403) throw new ChatInputError('provider_rejected', 422);
    throw new ChatInputError('translation_failed', 502);
  }
  return response.json();
}

export function createTranslator(llm: Pick<ReturnType<typeof createLlmService>, 'generate'>) {
  return async (userId: number, blocks: readonly string[], profile: TranslationProfile, options: TranslationOptions, requestSignal: AbortSignal) => {
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(35_000)]);
    const { provider, target, presetId } = profile;
    const { key, libreUrl, systemPrompt } = options;
    if ((provider === 'llm' && (!presetId || !systemPrompt)) || (provider === 'libre' && !libreUrl) ||
      ((provider === 'google-cloud' || provider === 'yandex' || provider === 'deepl') && !key)) {
      throw new ChatInputError('translation_not_configured');
    }

    async function translate(text: string): Promise<string> {
      signal.throwIfAborted();
      let translated: unknown;
      switch (provider) {
        case 'google': {
          const to = getCode(target) || getCode(language(target));
          if (!to) throw new ChatInputError('translation_settings_invalid');
          const google = new Translator({ to, requestFunction: (url: string, init: RequestInit) => fetch(url, { ...init, signal }) });
          translated = (await google.translate(text)).text;
          break;
        }
        case 'google-cloud': {
          const url = new URL('https://translation.googleapis.com/language/translate/v2');
          url.searchParams.set('key', key!);
          const result = await post(url, { q: text, target, format: 'text' }, signal) as { data?: { translations?: { translatedText?: string }[] } };
          translated = decodeEntities(result?.data?.translations?.[0]?.translatedText ?? '');
          break;
        }
        case 'yandex': {
          const result = await post('https://translate.api.cloud.yandex.net/translate/v2/translate',
            { texts: [text], targetLanguageCode: language(target), format: 'PLAIN_TEXT' }, signal, `Api-Key ${key}`) as { translations?: { text?: string }[] };
          translated = result?.translations?.[0]?.text;
          break;
        }
        case 'deepl': {
          const base = key!.endsWith(':fx') ? 'https://api-free.deepl.com' : 'https://api.deepl.com';
          const normalized = target.toUpperCase();
          const targetLang = normalized === 'EN' ? 'EN-US' : normalized === 'PT' ? 'PT-BR' : normalized;
          const result = await post(`${base}/v2/translate`, { text: [text], target_lang: targetLang }, signal,
            `DeepL-Auth-Key ${key}`) as { translations?: { text?: string }[] };
          translated = result?.translations?.[0]?.text;
          break;
        }
        case 'libre': {
          const result = await post(libreUrl!, { q: text, source: 'auto', target: language(target), format: 'text', api_key: key }, signal) as { translatedText?: string };
          translated = result?.translatedText;
          break;
        }
        case 'llm': {
          const result = await llm.generate(userId, { presetId: presetId!, messages: [
            { role: 'system', content: systemPrompt! },
            { role: 'user', content: text },
          ] }, signal);
          if (result.finishReason !== 'stop') throw new ChatInputError('translation_failed', 502);
          translated = result.message.parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
          break;
        }
      }
      signal.throwIfAborted();
      if (typeof translated !== 'string' || !translated.trim() || !translated.isWellFormed()) throw new ChatInputError('translation_failed', 502);
      return translated.trim();
    }

    try {
      const result: string[] = [];
      let outputLength = 0;
      for (const block of blocks) {
        let output = '';
        const segments = splitProtectedText(block);
        for (const [index, segment] of segments.entries()) {
          if (index % 2) { output += segment; continue; }
          for (const chunk of splitText(segment)) {
            const text = chunk.trim();
            const start = chunk.indexOf(text);
            output += text ? chunk.slice(0, start) + await translate(text) + chunk.slice(start + text.length) : chunk;
          }
          if (output.length > translationTextLimit * 2) throw new ChatInputError('translation_failed', 502);
        }
        outputLength += output.length;
        if (outputLength > translationTextLimit * 2) throw new ChatInputError('translation_failed', 502);
        result.push(output);
      }
      return result;
    } catch (error) {
      requestSignal.throwIfAborted();
      if (signal.aborted) throw new ChatInputError('timeout', 504);
      if (error instanceof ChatInputError) throw error;
      if (error instanceof LlmError) throw new ChatInputError(error.code, error.status);
      throw new ChatInputError('translation_failed', 502);
    }
  };
}
