import type { TextTokenEstimateRequest } from '@kuroko/contracts/llm';
import { useDebouncedValue } from '@mantine/hooks';
import { useStoreMap, useUnit } from 'effector-react';
import { useEffect, useId } from 'react';
import { $activeSession } from '../../platform/session/model';
import { $textEstimates, textEstimateClosed, textEstimateRequested } from '../../platform/token-counts/model';
import { useI18n } from '../i18n/i18n';
import classes from './TextTokenCount.module.css';

export function TextTokenCount({ text, target, htmlFor }: { text: string; target?: TextTokenEstimateRequest['target']; htmlFor?: string }) {
  const { t, number } = useI18n();
  const id = useId();
  const [session, request, close] = useUnit([$activeSession, textEstimateRequested, textEstimateClosed]);
  const state = useStoreMap({ store: $textEstimates, keys: [id], fn: (estimates, [key]) => estimates[key] ?? null });
  const [debounced] = useDebouncedValue(text, 400);

  useEffect(() => {
    if (!session || !text.trim() || text !== debounced) return;
    request({ id, input: { text, target } });
    return () => { close(id); };
  }, [session, id, text, target, debounced, request, close]);

  if (!state || state.request.session !== session || state.request.input.text !== text || state.request.input.target !== target) return null;
  if (state.failed) return <output className={classes.count} htmlFor={htmlFor} aria-live="off">{t('tokens.estimateUnavailable')}</output>;
  if (!state.result) return null;
  const count = number.format(state.result.tokens);
  const title = t(state.result.source === 'general' ? 'tokens.generalEstimate' : 'tokens.modelEstimate', { count });
  return <output className={classes.count} htmlFor={htmlFor} aria-live="off" title={title} aria-label={title}>
    {t('tokens.estimate', { count })}
  </output>;
}
