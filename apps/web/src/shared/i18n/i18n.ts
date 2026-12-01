import type { PluginText } from '../../modules/contracts';
import { combine, createEvent, createStore } from 'effector';
import { useUnit } from 'effector-react';
import { builtinInterfaceLocales, type BuiltinInterfaceLocale, type InterfaceLocale } from '@kuroko/contracts/frontendPlugin';
import { createBrowserPreference } from '../browser/preferences';
import type { ErrorCode } from '../http/api';
import { en } from './en';
import { ru, type MessageKey } from './ru';

export type { MessageKey } from './ru';

type MessageValues = Readonly<Record<string, string | number>>;
const defaultLocale = 'ru';
const messages: Record<BuiltinInterfaceLocale, Record<MessageKey, string> & Record<`error.${ErrorCode}`, string>> = { ru, en };

export function isBuiltinLocale(value: unknown): value is BuiltinInterfaceLocale {
  return builtinInterfaceLocales.some((locale) => value === locale);
}

const preference = createBrowserPreference<string>(
  'kuroko-locale-v1', defaultLocale, (value) => value ?? defaultLocale, String,
);
export const localeChanged = preference.changed;

type LocaleDictionary = { locale: InterfaceLocale; messages: Readonly<Record<string, string>> };

declare module '../../modules/contracts' {
  interface ExtensionContributions { 'i18n.locale': LocaleDictionary }
}

const placeholderPattern = /\{(\w+)\}/g;

function placeholders(text: string) {
  return [...new Set(Array.from(text.matchAll(placeholderPattern), ([, key]) => key))].sort().join(' ');
}

function forLocale({ code: locale, fallback: builtinLocale, direction }: InterfaceLocale, translations?: Readonly<Record<string, string>>) {
  const localePreference = [locale, builtinLocale];
  const number = new Intl.NumberFormat(localePreference);
  const plural = new Intl.PluralRules(localePreference);
  const clock = new Intl.DateTimeFormat(localePreference, { hour: '2-digit', minute: '2-digit' });
  const clockWithSeconds = new Intl.DateTimeFormat(localePreference, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const date = new Intl.DateTimeFormat(localePreference, { dateStyle: 'long', timeStyle: 'short' });
  const decimalSeparator = number.formatToParts(1.1).find(({ type }) => type === 'decimal')?.value ?? '.';
  const builtinMessages = messages[builtinLocale];
  const dictionary = new Map(Object.entries(translations ?? {}).filter(([key, value]) =>
    Object.hasOwn(builtinMessages, key) && placeholders(value) === placeholders(builtinMessages[key as MessageKey])));

  function t(key: MessageKey, values?: MessageValues) {
    const template = dictionary.get(key) ?? builtinMessages[key];
    return values ? template.replace(placeholderPattern, (match, name: string) => String(values[name] ?? match)) : template;
  }

  function pluginText(value: PluginText): string {
    return typeof value === 'string' ? t(value) : value[builtinLocale];
  }

  return { locale, builtinLocale, direction, t, pluginText, number, plural, clock, clockWithSeconds, date, decimalSeparator };
}

function builtin(code: BuiltinInterfaceLocale): InterfaceLocale {
  return { code, label: ru['locale.' + code as 'locale.ru' | 'locale.en'], fallback: code, direction: 'ltr' };
}
const builtins = { ru: builtin('ru'), en: builtin('en') };
export const i18n = { ru: forLocale(builtins.ru), en: forLocale(builtins.en) };
const defaultLanguages = builtinInterfaceLocales.map((code) => ({ value: code as string, label: builtins[code].label }));

export const localePacksRegistered = createEvent<readonly LocaleDictionary[]>();
const $languagePacks = createStore<readonly LocaleDictionary[]>([]).on(localePacksRegistered, (_, packs) => packs);
const $packI18n = $languagePacks.map((packs) => new Map(packs.map(({ locale, messages }) => [locale.code, forLocale(locale, messages)])));
export const $languageOptions = $languagePacks.map((packs) => [...defaultLanguages,
  ...packs.map(({ locale }) => ({ value: locale.code, label: locale.label }))]);
export const $i18n = combine(preference.$value, $packI18n, (selected, packs) =>
  isBuiltinLocale(selected) ? i18n[selected] : packs.get(selected) ?? i18n[defaultLocale]);
export const $builtinLocale = $i18n.map(({ builtinLocale }) => builtinLocale);
export const $interfaceLocale = $i18n.map(({ locale }) => locale);

export function useI18n() {
  return useUnit($i18n);
}
