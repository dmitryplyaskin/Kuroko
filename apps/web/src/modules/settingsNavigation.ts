import { CodedError } from '@kuroko/contracts/errors';
import { createContext, useContext } from 'react';
import type { RegisteredTab } from './registry';

type SettingsNavigation = {
  tabs: readonly RegisteredTab[];
  selectedKey: string;
  selectTab: (key: string) => void;
};

const context = createContext<SettingsNavigation | null>(null);

export const SettingsNavigationProvider = context.Provider;

export function useSettingsNavigation() {
  const navigation = useContext(context);
  if (!navigation) throw new CodedError('settings_navigation_unavailable');
  return navigation;
}

export function reloadSettingsTab(key: string) {
  window.history.replaceState({ ...window.history.state, kurokoReloadedSettingsTab: key }, '');
  window.location.reload();
}

export function readReloadedSettingsTab() {
  const key: unknown = typeof window === 'undefined' ? undefined : window.history.state?.kurokoReloadedSettingsTab;
  return typeof key === 'string' ? key : undefined;
}

export function takeReloadedSettingsTab() {
  const { kurokoReloadedSettingsTab, ...state } = window.history.state ?? {};
  if (typeof kurokoReloadedSettingsTab !== 'string') return;
  window.history.replaceState(state, '');
  return kurokoReloadedSettingsTab;
}
