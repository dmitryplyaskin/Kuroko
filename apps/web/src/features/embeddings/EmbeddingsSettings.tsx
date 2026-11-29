import { isModelId } from '@kuroko/contracts/connectionSettings';
import { defaultEmbeddingModels, embeddingProviders, isEmbeddingProvider } from '@kuroko/contracts/worldSearchSettings';
import { Alert, Button, NativeSelect, NumberInput, Switch, TextInput } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useEffect } from 'react';
import { useI18n } from '../../shared/i18n/i18n';
import {
  $embeddingBusy, $embeddingCheck, $embeddingDirty, $embeddingDraft, $embeddingError, $embeddingLoading, $embeddingState,
  embeddingsChanged, embeddingsCheckRequested, embeddingsOpened, embeddingsProgressRequested, embeddingsProviderChanged, embeddingsSaveRequested,
} from './model';
import classes from './EmbeddingsSettings.module.css';

export default function EmbeddingsSettings() {
  const { t, number } = useI18n();
  const { state, draft, dirty, busy, error, check, loading, open, refresh, chooseProvider, change, save, verify } = useUnit({
    state: $embeddingState, draft: $embeddingDraft, dirty: $embeddingDirty, busy: $embeddingBusy, error: $embeddingError,
    check: $embeddingCheck, loading: $embeddingLoading, open: embeddingsOpened, refresh: embeddingsProgressRequested,
    chooseProvider: embeddingsProviderChanged, change: embeddingsChanged, save: embeddingsSaveRequested, verify: embeddingsCheckRequested,
  });
  const indexing = Boolean(state?.settings.enabled && state.settings.dimensions !== null &&
    (state.settings.provider === 'ollama' || state.settings.keyId) && state.index.ready < state.index.total);
  useEffect(() => { open(); }, [open]);
  useEffect(() => {
    if (!indexing) return;
    const timer = window.setInterval(refresh, 4000);
    return () => window.clearInterval(timer);
  }, [indexing, refresh]);

  if (!state || !draft) return error ? <div className={classes.feedback}>
    <p role="alert">{t(`error.${error}`)}</p><Button variant="default" onClick={() => open()}>{t('common.retryLoad')}</Button>
  </div> : <output>{t('embeddings.loading')}</output>;

  const hasKey = draft.provider === 'ollama' || (draft.keyId !== null && state.keys.some(({ id }) => id === draft.keyId));
  const validModel = isModelId(draft.model.trim());
  const canSave = dirty && validModel && (!draft.enabled || hasKey);
  const { settings, index } = state;
  return <form className={classes.form} onSubmit={(event) => { event.preventDefault(); if (canSave) save(); }}>
    <Switch checked={draft.enabled} label={t('embeddings.enable')} description={t('embeddings.enableHelp')}
      disabled={Boolean(busy)} onChange={({ currentTarget }) => change({ enabled: currentTarget.checked })} />
    <div className={classes.fields}>
      <NativeSelect label={t('connection.provider')} value={draft.provider} disabled={Boolean(busy)}
        data={embeddingProviders.map((provider) => ({ value: provider, label: t(`embeddings.provider.${provider}`) }))}
        onChange={({ currentTarget }) => { if (isEmbeddingProvider(currentTarget.value)) chooseProvider(currentTarget.value); }} />
      <TextInput label={t('embeddings.model')} placeholder={defaultEmbeddingModels[draft.provider]} value={draft.model}
        required maxLength={256} disabled={Boolean(busy)} onChange={({ currentTarget }) => change({ model: currentTarget.value })} />
      {draft.provider === 'openrouter' && <div className={classes.fieldGroup}>
        <NativeSelect label={t('common.apiKey')} value={draft.keyId ?? ''} disabled={Boolean(busy)}
          data={[{ value: '', label: t('embeddings.chooseKey') }, ...state.keys.map(({ id, name }) => ({ value: id, label: name }))]}
          onChange={({ currentTarget }) => change({ keyId: currentTarget.value || null })} />
        <a href="#settings/connection">{t('embeddings.manageKeys')}</a>
      </div>}
    </div>
    {draft.provider === 'openrouter' && <p className={classes.notice}>{t('embeddings.remoteNotice')}</p>}
    <details className={classes.advanced}>
      <summary>{t('embeddings.advanced')}</summary>
      <NumberInput label={t('embeddings.minScore')} description={t('embeddings.minScoreHelp')} min={-1} max={1} step={0.05}
        value={draft.minScore ?? ''} disabled={Boolean(busy)} onChange={(value) => {
          if (typeof value === 'number' || value === '') change({ minScore: typeof value === 'number' ? value : null });
        }} />
    </details>
    {error && <Alert color="red" role="alert">{t(`error.${error}`)}</Alert>}
    {check && <output className={classes.check}>
      {t('embeddings.checkComplete', { dimensions: number.format(check.dimensions) })}
    </output>}
    <div className={classes.actions}>
      <Button type="submit" disabled={!canSave || loading || busy === 'check'} loading={busy === 'save'}>{t('common.save')}</Button>
      <Button type="button" variant="default" disabled={!validModel || !hasKey || loading || busy === 'save'} loading={busy === 'check'}
        onClick={() => verify()}>{t('embeddings.check')}</Button>
    </div>
    {settings.enabled && <output className={classes.status} aria-live="polite">
      {settings.provider === 'openrouter' && !settings.keyId ? t('embeddings.missingKey')
        : t('embeddings.indexProgress', { ready: number.format(index.ready), total: number.format(index.total) })}
    </output>}
  </form>;
}
