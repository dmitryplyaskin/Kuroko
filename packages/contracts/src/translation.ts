export const translationProviders = ['google', 'google-cloud', 'yandex', 'deepl', 'libre', 'llm'] as const;
export type TranslationProvider = (typeof translationProviders)[number];
export type TranslationKeyProvider = 'google-cloud' | 'yandex' | 'deepl' | 'libre';
export const translationKeyProviders: readonly TranslationKeyProvider[] = ['google-cloud', 'yandex', 'deepl', 'libre'];
export const translationInputTransform = 'kuroko.translation';

export type TranslationProfile = {
  provider: TranslationProvider;
  target: string;
  automatic: boolean;
  presetId: string | null;
};
export type TranslationSettings = { incoming: TranslationProfile; outgoing: TranslationProfile };
export type TranslationSettingsResponse = {
  settings: TranslationSettings;
  keys: TranslationKeyProvider[];
  presets: { id: string; name: string }[];
  libreAvailable: boolean;
  revision: number;
};
export type SaveTranslationSettings = {
  settings: TranslationSettings;
  revision: number;
  key?: { provider: TranslationKeyProvider; value: string | null };
};
export type TranslateMessageRequest = { chatId: string; revision: number; blocks: readonly string[] };
export type TranslateMessageResponse = { blocks: string[] };

export function defaultTranslationSettings(): TranslationSettings {
  return {
    incoming: { provider: 'google', target: 'ru', automatic: false, presetId: null },
    outgoing: { provider: 'google', target: 'en', automatic: false, presetId: null },
  };
}

export function isTranslationLanguage(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i.test(value);
}
