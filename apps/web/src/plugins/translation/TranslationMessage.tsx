import { useEffect, useMemo } from 'react';
import { useUnit } from 'effector-react';
import { CircleAlert, Languages, LoaderCircle } from 'lucide-react';
import type { MessagePresentationProps } from '../../features/chat/extensions';
import { useI18n } from '../../shared/i18n/i18n';
import { $translation, $visualTranslations, $visualTranslationVisibility, visualTranslationRequested, visualTranslationVisibilityChanged } from './model';

export function TranslationMessage({ chatId, message, texts, ready, active, render }: MessagePresentationProps) {
  const { t } = useI18n();
  const { config, cache, visibility, request, setVisibility } = useUnit({
    config: $translation, cache: $visualTranslations, visibility: $visualTranslationVisibility,
    request: visualTranslationRequested, setVisibility: visualTranslationVisibilityChanged,
  });
  const messageKey = JSON.stringify([chatId, message.id, message.time, message.realmStart?.id]);
  const revision = config?.revision;
  const ownGameText = message.role === 'user' ? message.modelText : undefined;
  const key = useMemo(() => JSON.stringify([chatId, revision, texts]), [chatId, revision, texts]);
  const result = cache.get(key);
  const hasText = ready && texts.some((text) => text.trim());
  const selected = visibility[messageKey];
  const automatic = config?.settings.incoming.automatic === true && message.role === 'assistant';
  const show = selected ?? automatic;
  useEffect(() => {
    if (!ownGameText && show && hasText && active && revision !== undefined && !result) {
      request({ key, chatId, blocks: texts, revision });
    }
  }, [ownGameText, show, hasText, active, revision, result, key, chatId, texts, request]);

  if (!hasText || revision === undefined) return render(texts);
  const placement = config?.settings.messageAction ?? 'toolbar';
  if (ownGameText) {
    const showOriginal = selected ?? (config?.settings.translateOwnMessages !== false);
    return render(showOriginal ? texts : [ownGameText], {
      placement, label: t(showOriginal ? 'translation.showGameText' : 'translation.showOriginal'), active: !showOriginal, disabled: false,
      icon: <Languages size={16} aria-hidden="true" />,
      run: () => setVisibility({ messageKey, visible: !showOriginal }),
    });
  }

  const pending = result?.status === 'pending';
  const translated = show && result?.status === 'ready';
  const failed = result?.status === 'failed';
  const label = pending ? t('translation.pending') : translated ? t('translation.showOriginal')
    : failed ? t('translation.retry') : t('translation.showTranslation');
  return render(translated ? result.blocks : texts, {
    placement, label, active: translated, disabled: pending,
    title: failed ? t(`error.${result.code}`) : label,
    icon: pending ? <LoaderCircle size={16} aria-hidden="true" /> : failed ? <CircleAlert size={16} aria-hidden="true" /> : <Languages size={16} aria-hidden="true" />,
    error: failed && show ? t(`error.${result.code}`) : undefined,
    run: () => {
      setVisibility({ messageKey, visible: !translated });
      if (!translated) request({ key, chatId, blocks: texts, revision, retry: failed });
    },
  });
}
