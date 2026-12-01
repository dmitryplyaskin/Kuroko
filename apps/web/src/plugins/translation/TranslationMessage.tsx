import { useEffect, useMemo, useState } from 'react';
import { useUnit } from 'effector-react';
import { VisuallyHidden } from '@mantine/core';
import { CircleAlert, Languages, LoaderCircle } from 'lucide-react';
import type { MessagePresentationProps } from '../../features/chat/extensions';
import { useI18n } from '../../shared/i18n/i18n';
import { $translation, $visualTranslations, visualTranslationRequested } from './model';

export function TranslationMessage({ chatId, message, texts, ready, active, render }: MessagePresentationProps) {
  const { t } = useI18n();
  const { config, cache, request } = useUnit({ config: $translation, cache: $visualTranslations, request: visualTranslationRequested });
  const [view, setView] = useState<{ key: string; translated: boolean }>();
  const revision = config?.revision;
  const key = useMemo(() => JSON.stringify([chatId, revision, texts]), [chatId, revision, texts]);
  const result = cache.get(key);
  const hasText = ready && texts.some((text) => text.trim());
  const automatic = config?.settings.incoming.automatic === true && message.role === 'assistant';
  const show = view?.key === key ? view.translated : automatic;
  useEffect(() => {
    if (automatic && show && hasText && active && revision !== undefined && !result) request({ key, chatId, blocks: texts, revision });
  }, [automatic, show, hasText, active, revision, result, key, chatId, texts, request]);

  if (!hasText || revision === undefined) return render(texts);
  const pending = result?.status === 'pending';
  const translated = show && result?.status === 'ready';
  const failed = result?.status === 'failed';
  const label = pending ? t('translation.pending') : translated ? t('translation.showOriginal') : failed ? t('translation.retry') : t('translation.showTranslation');
  return render(translated ? result.blocks : texts, <>
    <button type="button" className="icon-button" aria-label={label} title={failed ? t(`error.${result.code}`) : label}
      aria-pressed={translated} disabled={pending} onClick={() => {
        setView({ key, translated: !translated });
        if (!translated) request({ key, chatId, blocks: texts, revision, retry: failed });
      }}>
      {pending ? <LoaderCircle size={16} aria-hidden="true" /> : failed ? <CircleAlert size={16} aria-hidden="true" /> : <Languages size={16} aria-hidden="true" />}
    </button>
    {failed && show && <VisuallyHidden role="alert">{t(`error.${result.code}`)}</VisuallyHidden>}
  </>);
}
