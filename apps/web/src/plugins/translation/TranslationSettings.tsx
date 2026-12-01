import { useEffect, useState } from 'react';
import { Button, Group, PasswordInput, Select, Stack, Switch, TextInput } from '@mantine/core';
import { useUnit } from 'effector-react';
import { defaultTranslationPrompt, isTranslationLanguage, translationKeyProviders, translationPromptLimit, translationProviders,
  type TranslationDirection, type TranslationKeyProvider, type TranslationProfile, type TranslationSettingsResponse } from '@kuroko/contracts/translation';
import { useI18n } from '../../shared/i18n/i18n';
import { PromptTextarea } from '../../shared/prompt-templates/TemplateHelp';
import { $keyDraft, $profileDraft, $translation, $translationDirty, $translationSettingsBusy, $translationSettingsError,
  translationDisplayChanged, translationKeyChanged, translationProfileChanged, translationSettingsOpened, translationSettingsReset, translationSettingsRetried,
  translationSettingsSaved } from './model';
import classes from './TranslationSettings.module.css';

const providerNames = {
  google: 'Google Translate', 'google-cloud': 'Google Cloud Translation', yandex: 'Yandex Translate',
  deepl: 'DeepL', libre: 'LibreTranslate', llm: 'LLM',
};

function ProfileFields({ direction, profile, config, change }: {
  direction: TranslationDirection;
  profile: TranslationProfile;
  config: TranslationSettingsResponse;
  change: (changes: Partial<TranslationProfile>) => void;
}) {
  const { t } = useI18n();
  const incoming = direction === 'incoming';
  return <fieldset className="field-group">
    <legend>{t(incoming ? 'translation.incoming' : 'translation.outgoing')}</legend>
    <Stack gap="sm">
      <Switch label={t(incoming ? 'translation.automaticIncoming' : 'translation.automaticOutgoing')}
        checked={profile.automatic} onChange={(event) => change({ automatic: event.currentTarget.checked })} />
      <Select label={t('translation.provider')} allowDeselect={false} value={profile.provider}
        data={translationProviders.map((provider) => ({ value: provider, label: providerNames[provider], disabled: provider === 'libre' && !config.libreAvailable }))}
        onChange={(value) => { const provider = translationProviders.find((item) => item === value); if (provider) change({ provider }); }} />
      <TextInput label={t(incoming ? 'translation.displayLanguage' : 'translation.gameLanguage')} value={profile.target}
        description={t('translation.languageHint')} spellCheck={false} autoCapitalize="none" maxLength={21}
        onChange={(event) => change({ target: event.currentTarget.value.trim() })} />
      {profile.provider === 'google' && <p className={classes.hint}>{t('translation.googleHint')}</p>}
      {profile.provider === 'llm' && <>
        <Select label={t('translation.llmPreset')} data={config.presets.map(({ id, name }) => ({ value: id, label: name }))}
          value={profile.presetId} onChange={(presetId) => change({ presetId })} />
        <PromptTextarea scope="translation" label={t('translation.llmPrompt')} value={profile.prompt ?? defaultTranslationPrompt}
          autosize minRows={4} maxRows={12} maxLength={translationPromptLimit}
          onChange={(event) => change({ prompt: event.currentTarget.value })} />
        {profile.prompt != null && profile.prompt !== defaultTranslationPrompt && <Button type="button" variant="subtle" size="compact-sm"
          onClick={() => change({ prompt: defaultTranslationPrompt })}>{t('translation.resetPrompt')}</Button>}
      </>}
    </Stack>
  </fieldset>;
}

export default function TranslationSettingsView() {
  const { t } = useI18n();
  const { config, profiles, key, dirty, busy, error, opened, retry, change, changeDisplay, changeKey, save, reset } = useUnit({
    config: $translation, profiles: $profileDraft, key: $keyDraft, dirty: $translationDirty, busy: $translationSettingsBusy, error: $translationSettingsError,
    opened: translationSettingsOpened, retry: translationSettingsRetried, change: translationProfileChanged, changeKey: translationKeyChanged,
    save: translationSettingsSaved, reset: translationSettingsReset, changeDisplay: translationDisplayChanged,
  });
  const [keyProvider, setKeyProvider] = useState<TranslationKeyProvider>('deepl');
  useEffect(() => { opened(); }, [opened]);

  if (!config) return error ? <Stack gap="xs" align="start">
    <p role="alert">{t(`error.${error}`)}</p>
    <Button type="button" variant="default" onClick={retry}>{t('common.retryLoad')}</Button>
  </Stack> : <output>{t('translation.loading')}</output>;
  const valid = [profiles.incoming, profiles.outgoing].every(({ target, provider, presetId, prompt }) =>
    isTranslationLanguage(target) && (provider !== 'llm' || (presetId !== null && Boolean((prompt ?? defaultTranslationPrompt).trim()))));
  const pendingKey = key?.provider === keyProvider ? key.value : undefined;
  return <form className={classes.form} onSubmit={(event) => { event.preventDefault(); if (valid && dirty && !busy) save(); }}>
    <fieldset className={classes.controls} disabled={busy}>
      <p className={classes.hint}>{t('translation.dataHint')}</p>
      <div className={classes.profiles}>
        {(['incoming', 'outgoing'] as const).map((direction) => <ProfileFields key={direction} direction={direction} profile={profiles[direction]}
          config={config} change={(changes) => change({ direction, changes })} />)}
      </div>
      <fieldset className="field-group">
        <legend>{t('translation.chatDisplay')}</legend>
        <Stack gap="sm">
          <Select label={t('translation.messageAction')} allowDeselect={false} value={profiles.messageAction ?? 'toolbar'}
            data={[{ value: 'toolbar', label: t('translation.toolbar') }, { value: 'menu', label: t('translation.menu') }]}
            onChange={(value) => { if (value === 'toolbar' || value === 'menu') changeDisplay({ messageAction: value }); }} />
          <Switch label={t('translation.showDraftButton')} checked={profiles.showDraftButton !== false}
            onChange={(event) => changeDisplay({ showDraftButton: event.currentTarget.checked })} />
          <Switch label={t('translation.translateOwnMessages')} checked={profiles.translateOwnMessages !== false}
            onChange={(event) => changeDisplay({ translateOwnMessages: event.currentTarget.checked })} />
        </Stack>
      </fieldset>
      <fieldset className="field-group">
        <legend>{t('translation.keys')}</legend>
        <Stack gap="sm">
          <Select label={t('translation.provider')} allowDeselect={false} value={keyProvider}
            data={translationKeyProviders.map((provider) => ({ value: provider, label: providerNames[provider] }))}
            onChange={(value) => { const provider = translationKeyProviders.find((item) => item === value); if (provider) setKeyProvider(provider); }} />
          <PasswordInput label={t('translation.key')} value={pendingKey ?? ''} autoComplete="new-password" maxLength={2048}
            description={pendingKey === null ? t('translation.keyPendingRemoval') : config.keys.includes(keyProvider) ? t('translation.keySaved') : undefined}
            onChange={(event) => changeKey(event.currentTarget.value ? { provider: keyProvider, value: event.currentTarget.value } : null)} />
          {config.keys.includes(keyProvider) && pendingKey !== null && <Button type="button" variant="subtle" color="red" size="compact-sm"
            onClick={() => changeKey({ provider: keyProvider, value: null })}>{t('translation.removeKey')}</Button>}
          {key && key.provider !== keyProvider && <p className={classes.hint}>{t('translation.otherKeyPending', { provider: providerNames[key.provider] })}</p>}
        </Stack>
      </fieldset>
    </fieldset>
    {error && <p role="alert">{t(`error.${error}`)}</p>}
    {error === 'translation_settings_conflict' && <Button type="button" variant="default" disabled={busy} onClick={retry}>{t('common.retryLoad')}</Button>}
    <Group>
      <Button type="submit" loading={busy} disabled={!dirty || !valid}>{t('common.save')}</Button>
      <Button type="button" variant="default" disabled={!dirty || busy} onClick={reset}>{t('common.cancel')}</Button>
    </Group>
  </form>;
}
