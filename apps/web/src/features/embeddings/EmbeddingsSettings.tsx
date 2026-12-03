import { defaultEmbeddingModels, embeddingProviders, isEmbeddingProvider } from '@kuroko/contracts/worldSearchSettings';
import { Alert, Button, NativeSelect, NumberInput, Switch, TextInput } from '@mantine/core';
import { useUnit } from 'effector-react';
import { useEffect } from 'react';
import { UiSlot } from '../../modules/UiSlot';
import { useI18n } from '../../shared/i18n/i18n';
import { PresetControls } from '../../shared/presets/PresetControls';
import {
  $activeEmbeddingPreset, $embeddingBusy, $embeddingCanSave, $embeddingCanVerify, $embeddingCheck, $embeddingDraft,
  $embeddingError, $embeddingLoading, $embeddingState, embeddingPresetControls,
  embeddingsChanged, embeddingsCheckRequested, embeddingsClosed, embeddingsOpened, embeddingsProviderChanged,
} from './model';
import classes from './EmbeddingsSettings.module.css';

export default function EmbeddingsSettings() {
  const { t, number } = useI18n();
  const { state, active, draft, canSave, canVerify, busy, error, check, loading, open, close, chooseProvider, change, verify } = useUnit({
    state: $embeddingState, active: $activeEmbeddingPreset, draft: $embeddingDraft, canSave: $embeddingCanSave, canVerify: $embeddingCanVerify,
    busy: $embeddingBusy, error: $embeddingError, check: $embeddingCheck, loading: $embeddingLoading,
    open: embeddingsOpened, close: embeddingsClosed,
    chooseProvider: embeddingsProviderChanged, change: embeddingsChanged, verify: embeddingsCheckRequested,
  });
  useEffect(() => { open(); return close; }, [open, close]);

  if (!state) return error ? <div className={classes.feedback}>
    <p role="alert">{t(`error.${error}`)}</p><Button variant="default" onClick={() => open()}>{t('common.retryLoad')}</Button>
  </div> : <output>{t('embeddings.loading')}</output>;

  const { index } = state;
  const disabled = Boolean(busy) || loading;
  return <div className={classes.form}>
    <PresetControls presets={state.presets} selectedId={state.activePresetId} disabled={disabled}
      saveDisabled={!canSave} model={embeddingPresetControls} />
    <UiSlot key={state.activePresetId} name="settings.embeddings"
      context={{ presetId: state.activePresetId, provider: draft.provider, model: draft.model, enabled: draft.enabled }} />
    <Switch checked={draft.enabled} label={t('embeddings.enable')} description={t('embeddings.enableHelp')}
      disabled={disabled} onChange={({ currentTarget }) => change({ enabled: currentTarget.checked })} />
    <div className={classes.fields}>
      <NativeSelect label={t('connection.provider')} value={draft.provider} disabled={disabled}
        data={embeddingProviders.map((provider) => ({ value: provider, label: t(`embeddings.provider.${provider}`) }))}
        onChange={({ currentTarget }) => { if (isEmbeddingProvider(currentTarget.value)) chooseProvider(currentTarget.value); }} />
      <TextInput label={t('embeddings.model')} placeholder={defaultEmbeddingModels[draft.provider]} value={draft.model}
        required maxLength={256} disabled={disabled} onChange={({ currentTarget }) => change({ model: currentTarget.value })} />
      {draft.provider === 'openrouter' && <div className={classes.fieldGroup}>
        <NativeSelect label={t('common.apiKey')} value={draft.keyId ?? ''} disabled={disabled}
          data={[{ value: '', label: t('embeddings.chooseKey') }, ...state.keys.map(({ id, name }) => ({ value: id, label: name }))]}
          onChange={({ currentTarget }) => change({ keyId: currentTarget.value || null })} />
        <a href="#settings/connection">{t('embeddings.manageKeys')}</a>
      </div>}
    </div>
    {draft.provider === 'openrouter' && <p className={classes.notice}>{t('embeddings.remoteNotice')}</p>}
    <details className={classes.advanced}>
      <summary>{t('embeddings.advanced')}</summary>
      <NumberInput label={t('embeddings.minScore')} description={t('embeddings.minScoreHelp')} min={-1} max={1} step={0.05}
        value={draft.minScore ?? ''} disabled={disabled} onChange={(value) => {
          if (typeof value === 'number' || value === '') change({ minScore: typeof value === 'number' ? value : null });
        }} />
    </details>
    {error && <Alert color="red" role="alert">{t(`error.${error}`)}</Alert>}
    {check && <output className={classes.check}>
      {t('embeddings.checkComplete', { dimensions: number.format(check.dimensions) })}
    </output>}
    <div><Button type="button" variant="default" disabled={!canVerify || disabled} loading={busy === 'check'}
      onClick={() => verify()}>{t('embeddings.check')}</Button></div>
    {active?.enabled && <output className={classes.status} aria-live="polite">
      {active.provider === 'openrouter' && !active.keyId ? t('embeddings.missingKey')
        : t('embeddings.indexProgress', { ready: number.format(index.ready), total: number.format(index.total) })}
    </output>}
  </div>;
}
