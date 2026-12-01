import { NativeSelect } from '@mantine/core';
import { useUnit } from 'effector-react';
import { $languageOptions, localeChanged, useI18n } from './i18n';

export function LanguageSelect({ compact = false }: { compact?: boolean }) {
  const { locale, t } = useI18n();
  const [setLocale, options] = useUnit([localeChanged, $languageOptions]);
  const label = t('locale.label');

  return (
    <NativeSelect label={compact ? undefined : label} aria-label={compact ? label : undefined}
      size={compact ? 'sm' : undefined} value={locale}
      data={options}
      onChange={(event) => {
        const { value } = event.currentTarget;
        if (options.some((option) => option.value === value)) setLocale(value);
      }} />
  );
}
