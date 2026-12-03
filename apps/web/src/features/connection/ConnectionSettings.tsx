import { useI18n } from '../../shared/i18n/i18n';
import { ActionIcon, Autocomplete, Button, NativeSelect, NumberInput, TextInput, Tooltip } from '@mantine/core';
import { ChevronDown, KeyRound } from 'lucide-react';
import { useUnit } from 'effector-react';
import { useCallback, useEffect, useId, useRef } from 'react';
import { UiSlot } from '../../modules/UiSlot';
import {
  connectionParameterRanges, customUrlLimit, isConnectionChoice, isModelId, isOptionalConnectionNumber, isProvider, isTokenizerRepo, providers, readCustomBaseUrl,
  type ConnectionNumericField,
} from '@kuroko/contracts/connectionSettings';
import { verbosityLevels } from '@kuroko/contracts/generationSettings';
import { PresetControls } from '../../shared/presets/PresetControls';
import { draftGenerationCapabilities, numericValue, validDraftThinkingBudget } from './connectionDraft';
import { ProviderKeysDialog } from './ProviderKeysDialog';
import {
  $connectionDirty, $connectionLoad, $connectionSelection, $keyManagerOpen, $keyPending, $keySubmission, $presetPending,
  connectionDraftChanged, connectionEndpointsRequested, connectionModelsRequested, connectionTabClosed,
  connectionPresetControls, connectionProviderChanged, connectionRetryRequested, keyManagerClosed, keyManagerOpened,
} from './model';
import { $modelCatalog, $openRouterEndpoints } from './modelCatalog';
import classes from './ConnectionSettings.module.css';

const providerOptions = Object.entries(providers).map(([value, { label }]) => ({ value, label }));

export default function ConnectionSettings() {
  const { t, number, decimalSeparator } = useI18n();
  const {
    load, retry, selection, dirty, saving, keyPending, catalog, updateDraft, changeProvider,
    loadModels, endpoints, loadEndpoints, keySubmission, closeTab, keyManagerOpen, openKeyManager, dismissKeyManager,
  } = useUnit({
    load: $connectionLoad, dirty: $connectionDirty, retry: connectionRetryRequested, selection: $connectionSelection, saving: $presetPending,
    keyPending: $keyPending, catalog: $modelCatalog, updateDraft: connectionDraftChanged,
    changeProvider: connectionProviderChanged,
    loadModels: connectionModelsRequested, keySubmission: $keySubmission,
    endpoints: $openRouterEndpoints, loadEndpoints: connectionEndpointsRequested,
    closeTab: connectionTabClosed, keyManagerOpen: $keyManagerOpen, openKeyManager: keyManagerOpened, dismissKeyManager: keyManagerClosed,
  });
  const { draft, keyId, providerKeys, keyOriginIssue } = selection;
  const keyIssueId = useId();
  const keyManagerTrigger = useRef<HTMLButtonElement>(null);

  const closeKeyManager = useCallback(() => {
    dismissKeyManager();
    requestAnimationFrame(() => keyManagerTrigger.current?.focus());
  }, [dismissKeyManager]);

  useEffect(() => closeTab, [closeTab]);

  useEffect(() => {
    if (keySubmission.status === 'added') {
      const frame = requestAnimationFrame(() => keyManagerTrigger.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [keySubmission]);

  if (load.status === 'error') {
    return (
      <div className={classes['connection-feedback']}>
        <p role="alert">{t(`error.${load.code}`)}</p>
        <Button variant="default" onClick={retry}>{t('common.retryLoad')}</Button>
      </div>
    );
  }
  if (load.status === 'loading') return <output>{t('connection.loading')}</output>;

  const { provider } = draft;
  const providerConfig = providers[provider];
  const providerLabel = provider === 'custom' ? t('connection.custom') : providerConfig.label;
  const ranges = connectionParameterRanges(provider);
  const models = catalog.status === 'ready' ? catalog.models : [];
  const model = models.find(({ id }) => id === draft.model.trim());
  const modelLimits = [
    model?.contextLimit && t('connection.contextLimit', { count: number.format(model.contextLimit) }),
    model?.inputLimit && t('connection.inputLimit', { count: number.format(model.inputLimit) }),
    model?.outputLimit && t('connection.outputLimit', { count: number.format(model.outputLimit) }),
  ].filter(Boolean).join(' · ');
  const loadingModels = catalog.status === 'loading';
  const loadingEndpoints = endpoints.status === 'loading';
  const routes = endpoints.status === 'ready' ? endpoints.endpoints : [];
  const generation = draftGenerationCapabilities(draft, model, routes.find(({ tag }) => tag === draft.openrouterProvider));
  const hasReasoning = Boolean(generation.efforts?.length || generation.modes?.length || generation.budget || generation.verbosity);
  const routeOptions = [{ value: '', label: t('connection.openrouterAutomatic') },
    ...routes.map(({ tag, name }) => ({ value: tag, label: `${name} (${tag})` }))];
  if (draft.openrouterProvider && !routes.some(({ tag }) => tag === draft.openrouterProvider)) {
    routeOptions.push({ value: draft.openrouterProvider, label: draft.openrouterProvider });
  }
  const keyOptions = [{ value: '', label: providerKeys.length ? t('connection.noKey') : t('connection.noSavedKeys') },
    ...providerKeys.map(({ id, name }) => ({ value: id, label: name }))];
  function numberField(field: ConnectionNumericField, label: string, description: string) {
    const range = { ...ranges[field] };
    if (field === 'topP' && generation.minTopP !== undefined) range.min = generation.minTopP;
    const { min, max, integer } = range;
    const invalid = field === 'thinkingBudget' ? !validDraftThinkingBudget(draft, generation)
      : !isOptionalConnectionNumber(numericValue(draft[field]), range);
    const error = invalid ? field === 'thinkingBudget' ? t('connection.budgetInvalid') :
      t(integer ? max === Number.MAX_SAFE_INTEGER ? 'error.number_integer_min' : 'connection.integerRange' : 'error.number_range', {
        min: number.format(min), max: number.format(max),
      }) : undefined;
    return <NumberInput key={field} label={label} description={description} value={draft[field]} placeholder={t('connection.defaultValue')}
      min={min} max={max} step={integer ? 1 : 0.05} allowDecimal={!integer} allowNegative={min < 0} clampBehavior="none" hideControls
      decimalSeparator={decimalSeparator} allowedDecimalSeparators={[',', '.']}
      error={error} onChange={(value) => updateDraft({ [field]: value })} />;
  }

  const defaultOption = { value: '', label: t('connection.defaultValue') };
  const budget = generation.budget;
  const budgetHint = budget ? draft.provider === 'anthropic' ? t('connection.anthropicBudgetHint')
    : draft.provider === 'gemini' ? t('connection.geminiBudgetHint', {
      min: number.format(budget.min), max: number.format(budget.max),
    }) + (budget.min === 0 || budget.special?.includes(0) ? ` ${t('connection.geminiZeroBudget')}` : '')
      : t('connection.openrouterBudgetHint') : '';

  return (
    <>
      <div className={classes['connection-preset']}>
        <PresetControls presets={load.data.presets} selectedId={load.data.activePresetId} disabled={saving || keyPending}
          saveDisabled={loadingModels || loadingEndpoints || Boolean(keyOriginIssue)} hasUnsavedChanges={dirty} model={connectionPresetControls} />
      </div>
      <UiSlot key={load.data.activePresetId} name="settings.connection" className={classes.extension}
        context={{ presetId: load.data.activePresetId, provider, model: draft.model, dirty }} />
      <div className={classes['connection-columns']}>
        <fieldset className={['field-group', classes['connection-group']].join(' ')} disabled={saving}>
          <legend>{t('connection.providerAndModel')}</legend>
          <NativeSelect label={t('connection.provider')} value={provider}
            data={providerOptions.map((option) => option.value === 'custom' ? { ...option, label: t('connection.custom') } : option)} onChange={(event) => {
            const next = event.currentTarget.value;
            if (isProvider(next)) changeProvider(next);
          }} />
          {provider === 'custom' && (
            <TextInput type="url" required label={t('connection.baseUrl')} description={t('connection.baseUrlHint')}
              placeholder="https://example.com/v1" value={draft.baseUrl} maxLength={customUrlLimit} spellCheck={false}
              error={draft.baseUrl && !readCustomBaseUrl(draft.baseUrl) ? t('error.custom_api_url_invalid') : undefined}
              onChange={(event) => updateDraft({ baseUrl: event.currentTarget.value })} />
          )}
          <div className={classes['connection-key-control']}>
            <NativeSelect label={t('common.apiKey')} value={keyId} data={keyOptions}
              aria-invalid={Boolean(keyOriginIssue) || undefined} aria-describedby={keyOriginIssue ? keyIssueId : undefined}
              onChange={(event) => updateDraft({ keyId: event.currentTarget.value })} />
            <Tooltip label={t('connection.providerKeys', { provider: providerLabel })} events={{ hover: true, focus: true, touch: false }}>
              <ActionIcon ref={keyManagerTrigger} type="button" variant="default" size={44} aria-label={t('connection.manageKeys', { provider: providerLabel })}
                aria-haspopup="dialog" onClick={openKeyManager}>
                <KeyRound size={19} aria-hidden="true" />
              </ActionIcon>
            </Tooltip>
            {keyOriginIssue && <p id={keyIssueId} role="alert" className={classes['connection-error']}>{t(`error.${keyOriginIssue}`)}</p>}
          </div>
          <Autocomplete label={t('common.model')} required description={models.length
            ? t('connection.modelListHint') : t('connection.modelIdHint')}
            maxLength={256} autoComplete="off" spellCheck={false} value={draft.model}
            data={models.map(({ id }) => id)} limit={60} rightSectionPointerEvents="none"
            rightSection={models.length ? <ChevronDown size={15} aria-hidden="true" /> : undefined}
            error={Boolean(draft.model.trim()) && !isModelId(draft.model.trim()) ? t('error.model_id_invalid') : undefined}
            onChange={(value) => updateDraft({ model: value })} />
          {modelLimits && <p className={classes['connection-hint']}>{t('connection.modelLimits', { limits: modelLimits })}</p>}
          <div className={classes['connection-catalog']}>
            <Button type="button" variant="default" loading={loadingModels} disabled={Boolean(keyOriginIssue)} onClick={loadModels}>
              {models.length ? t('connection.refreshModels') : t('connection.loadModels')}
            </Button>
            {catalog.status === 'error' && <p className={classes['connection-error']} role="alert">{t(`error.${catalog.code}`)}</p>}
            <output className={classes['connection-hint']}>
              {loadingModels && t('connection.loadingModels')}
              {catalog.status === 'ready' && (models.length
                ? t('connection.modelsFound', { count: number.format(models.length) })
                : t('connection.noModels'))}
            </output>
          </div>
          {provider === 'openrouter' && (
            <div className={classes['connection-group']}>
              <NativeSelect label={t('connection.openrouterProvider')} value={draft.openrouterProvider} data={routeOptions}
                onChange={(event) => updateDraft({ openrouterProvider: event.currentTarget.value })} />
              <div className={classes['connection-catalog']}>
                <Button type="button" variant="default" loading={loadingEndpoints} onClick={loadEndpoints}>
                  {t('connection.loadOpenrouterProviders')}
                </Button>
                {endpoints.status === 'error' && <p className={classes['connection-error']} role="alert">{t(`error.${endpoints.code}`)}</p>}
                <output className={classes['connection-hint']}>
                  {loadingEndpoints && t('common.loading')}
                  {endpoints.status === 'ready' && !routes.length && t('connection.noOpenrouterProviders')}
                </output>
              </div>
            </div>
          )}
          {provider === 'custom' && (
            <TextInput label={t('connection.tokenizerRepo')} description={t('connection.tokenizerRepoHint')}
              placeholder="Qwen/Qwen3-32B" value={draft.tokenizerRepo} maxLength={193} spellCheck={false}
              error={draft.tokenizerRepo.trim() && !isTokenizerRepo(draft.tokenizerRepo.trim()) ? t('error.tokenizer_repo_invalid') : undefined}
              onChange={(event) => updateDraft({ tokenizerRepo: event.currentTarget.value })} />
          )}
        </fieldset>

        <div>
          <fieldset className={['field-group', classes['connection-group']].join(' ')} disabled={saving}>
            <legend>{t('connection.tokenLimits')}</legend>
            <div className={classes['connection-fields']}>
              {numberField('contextTokens', t('connection.context'), t('connection.contextHint'))}
              {numberField('responseTokens', t('connection.response'), t('connection.responseHint'))}
            </div>
          </fieldset>
          <fieldset className={['field-group', classes['connection-group'], classes['connection-generation']].join(' ')} disabled={saving}>
            <legend>{t('connection.generation')}</legend>
            <p className={classes['connection-hint']}>{t(hasReasoning || generation.samplers.length ? 'connection.generationHint' : 'connection.noGenerationSettings')}</p>
            {hasReasoning && <div className={classes['connection-fields']}>
              {generation.modes?.length ? <NativeSelect label={t('connection.thinkingMode')}
                description={t(provider === 'anthropic' ? 'connection.thinkingModeHint' : 'connection.openrouterThinkingModeHint')}
                data={[defaultOption, ...generation.modes.map((value) => ({ value, label: t(`connection.mode.${value}`) }))]}
                value={draft.thinkingMode && generation.modes.includes(draft.thinkingMode) ? draft.thinkingMode : ''}
                onChange={({ currentTarget: { value } }) => updateDraft({ thinkingMode: isConnectionChoice('thinkingMode', value) ? value : '' })} /> : null}
              {generation.efforts?.length ? <NativeSelect label={t('connection.reasoningEffort')} description={t('connection.reasoningEffortHint')}
                data={[defaultOption, ...generation.efforts.map((value) => ({ value, label: t(`connection.level.${value}`) }))]}
                value={draft.reasoningEffort && generation.efforts.includes(draft.reasoningEffort) ? draft.reasoningEffort : ''}
                onChange={({ currentTarget: { value } }) => updateDraft({ reasoningEffort: isConnectionChoice('reasoningEffort', value) ? value : '' })} /> : null}
              {budget && numberField('thinkingBudget', t('connection.thinkingBudget'), budgetHint)}
              {generation.verbosity && <NativeSelect label={t('connection.verbosity')} description={t('connection.verbosityHint')}
                data={[defaultOption, ...verbosityLevels.map((value) => ({ value, label: t(`connection.level.${value}`) }))]}
                value={draft.verbosity} onChange={({ currentTarget: { value } }) => updateDraft({ verbosity: isConnectionChoice('verbosity', value) ? value : '' })} />}
            </div>}
            {generation.samplers.length > 0 && <div className={classes['connection-fields']}>
              {generation.samplers.map((field) => numberField(field, t(`connection.${field}`),
                t(field === 'topP' && generation.minTopP !== undefined ? 'connection.thinkingTopPHint' : `connection.${field}Hint`)))}
            </div>}
          </fieldset>
        </div>
      </div>

      {keyManagerOpen && (
        <ProviderKeysDialog provider={provider} keys={providerKeys} baseUrl={draft.baseUrl} selectedId={keyId} onClose={closeKeyManager} />
      )}
    </>
  );
}
