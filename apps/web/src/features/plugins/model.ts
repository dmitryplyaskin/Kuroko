import { createEffect, createEvent, createStore, sample } from 'effector';
import { reloadWithConfirmation } from '../../platform/browser/reload';

const storageKey = 'kuroko-disabled-plugins-v1';
export function parseDisabledPlugins(value: string | null): string[] {
  try {
    const parsed: unknown = value === null ? [] : JSON.parse(value);
    return Array.isArray(parsed) ? [...new Set(parsed.filter((id): id is string => typeof id === 'string'))] : [];
  } catch {
    return [];
  }
}

export function readDisabledPlugins(): string[] {
  try { return parseDisabledPlugins(window.localStorage.getItem(storageKey)); }
  catch { return []; }
}

export const pluginChangeRequested = createEvent<{ id: string; required: boolean; enabled: boolean; hasUnsavedChanges: boolean; confirmMessage: string }>();
const changePluginFx = createEffect(({ id, required, enabled, hasUnsavedChanges, confirmMessage }: {
  id: string; required: boolean; enabled: boolean; hasUnsavedChanges: boolean; confirmMessage: string;
}) => {
  if (required) return;
  reloadWithConfirmation(hasUnsavedChanges, confirmMessage, () => {
    const disabled = new Set(readDisabledPlugins());
    if (enabled) disabled.delete(id); else disabled.add(id);
    window.localStorage.setItem(storageKey, JSON.stringify([...disabled]));
  });
});
export const $pluginChangeFailed = createStore(false)
  .on(changePluginFx.fail, () => true)
  .reset(pluginChangeRequested);
sample({ clock: pluginChangeRequested, target: changePluginFx });
