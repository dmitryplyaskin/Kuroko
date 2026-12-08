import { defaultEmbeddingModels, embeddingProviders, isEmbeddingProvider } from '@kuroko/contracts/worldSearchSettings';
import { ActionIcon, Button, NativeSelect, NumberInput, Switch, TextInput, Tooltip } from '@mantine/core';
import { useUnit } from 'effector-react';
import { ChevronDown, KeyRound } from 'lucide-react';
import { useEffect } from 'react';
import { UiSlot } from '../../modules/UiSlot';
import { useI18n } from '../../shared/i18n/i18n';
import { PresetControls } from '../../shared/presets/PresetControls';
import form from '../../shared/styles/SettingsForm.module.css';
import {
  $activeEmbeddingPreset, $embeddingBusy, $embeddingCanSave, $embeddingCanVerify, $embeddingCheck, $embeddingDraft,
  $embeddingDirty, $embeddingError, $embeddingLoading, $embeddingSelectedPresetId, $embeddingState, embeddingPresetControls,
  embeddingsChanged, embeddingsCheckRequested, embeddingsClosed, embeddingsOpened, embeddingsProviderChanged,
} from './model';
import classes from './EmbeddingsSettings.module.css';

export default function EmbeddingsSettings() {
  const { t, number } = useI18n();
  const { state, active, selectedId, draft, dirty, canSave, canVerify, busy, error, check, loading, open, close, chooseProvider, change, verify } = useUnit({
    state: $embeddingState, active: $activeEmbeddingPreset, selectedId: $embeddingSelectedPresetId, draft: $embeddingDraft, dirty: $embeddingDirty,
    canSave: $embeddingCanSave, canVerify: $embeddingCanVerify,
    busy: $embeddingBusy, error: $embeddingError, check: $embeddingCheck, loading: $embeddingLoading,
    open: embeddingsOpened, close: embeddingsClosed,
    chooseProvider: embeddingsProviderChanged, change: embeddingsChanged, verify: embeddingsCheckRequested,
  });
  useEffect(() => { open(); return close; }, [open, close]);

  if (!state) return error ? <div className={form.feedback}>
    <p role="alert">{t(`error.${error}`)}</p><Button variant="default" onClick={() => open()}>{t('common.retryLoad')}</Button>
  </div> : <output>{t('embeddings.loading')}</output>;

  const { index } = state;
  const disabled = Boolean(busy) || loading;
  return <>
    <div className={form.preset}>
      <PresetControls presets={state.presets} selectedId={selectedId} disabled={disabled}
        saveDisabled={!canSave} hasUnsavedChanges={dirty} model={embeddingPresetControls} />
    </div>
    <UiSlot key={selectedId} name="settings.embeddings" className={form.extension}
      context={{ presetId: selectedId, provider: draft.provider, model: draft.model, enabled: draft.enabled }} />
    <div className={form.columns}>
      <fieldset className={`field-group ${form.group}`} disabled={disabled}>
        <legend>{t('connection.providerAndModel')}</legend>
        <NativeSelect label={t('connection.provider')} value={draft.provider}
          data={embeddingProviders.map((provider) => ({ value: provider, label: t(`embeddings.provider.${provider}`) }))}
          onChange={({ currentTarget }) => { if (isEmbeddingProvider(currentTarget.value)) chooseProvider(currentTarget.value); }} />
        {draft.provider === 'openrouter' && <div className={form.keyControl}>
          <NativeSelect label={t('common.apiKey')} value={draft.keyId ?? ''}
            data={[{ value: '', label: t('embeddings.chooseKey') }, ...state.keys.map(({ id, name }) => ({ value: id, label: name }))]}
            onChange={({ currentTarget }) => change({ keyId: currentTarget.value || null })} />
          <Tooltip label={t('embeddings.manageKeys')} events={{ hover: true, focus: true, touch: false }}>
            <ActionIcon component="a" href="#settings/connection" variant="default" size={44} aria-label={t('embeddings.manageKeys')}>
              <KeyRound size={19} aria-hidden="true" />
            </ActionIcon>
          </Tooltip>
        </div>}
        <TextInput label={t('embeddings.model')} placeholder={defaultEmbeddingModels[draft.provider]} value={draft.model}
          required maxLength={256} onChange={({ currentTarget }) => change({ model: currentTarget.value })} />
        {draft.provider === 'openrouter' && <p className={form.hint}>{t('embeddings.remoteNotice')}</p>}
        <div className={form.actions}>
          <Button type="button" variant="default" disabled={!canVerify || disabled} loading={busy === 'check'}
            onClick={() => verify()}>{t('embeddings.check')}</Button>
          {error && <p className={form.error} role="alert">{t(`error.${error}`)}</p>}
          {check && <output className={form.hint}>
            {t('embeddings.checkComplete', { dimensions: number.format(check.dimensions) })}
          </output>}
        </div>
      </fieldset>
      <fieldset className={`field-group ${form.group}`} disabled={disabled}>
        <legend>{t('embeddings.search')}</legend>
        <Switch checked={draft.enabled} label={t('embeddings.enable')} description={t('embeddings.enableHelp')}
          onChange={({ currentTarget }) => change({ enabled: currentTarget.checked })} />
        <details className={classes.advanced}>
          <summary>{t('embeddings.advanced')}<ChevronDown size={16} aria-hidden="true" /></summary>
          <NumberInput label={t('embeddings.minScore')} description={t('embeddings.minScoreHelp')} min={-1} max={1} step={0.05}
            value={draft.minScore ?? ''} onChange={(value) => {
              if (typeof value === 'number' || value === '') change({ minScore: typeof value === 'number' ? value : null });
            }} />
        </details>
        {active?.enabled && <output className={`${form.hint} ${classes.status}`} aria-live="polite">
          {active.provider === 'openrouter' && !active.keyId ? t('embeddings.missingKey')
            : t('embeddings.indexProgress', { ready: number.format(index.ready), total: number.format(index.total) })}
        </output>}
      </fieldset>
    </div>
  </>;
}
