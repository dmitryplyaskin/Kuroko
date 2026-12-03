import * as React from 'react';
import { createStore, createWatch, scopeBind, type Scope } from 'effector';
import { Pencil } from 'lucide-react';
import type { ChatInputMode } from '../features/chat/extensions';
import { notifications } from '@mantine/notifications';
import { ActionIcon, Button, TextInput, Textarea, Switch, Select, Stack, Group, Alert, Modal } from '@mantine/core';
import { useUnit } from 'effector-react';
import { $builtinLocale, $interfaceLocale } from '../shared/i18n/i18n';
import { readLocaleMessages, type InstalledFrontendPlugin, type PluginLocalizedText } from '@kuroko/contracts/frontendPlugin';
import { api } from '../shared/http/api';
import { $activeSession, sessionStarted, sessionEnded, protectedRequestFailed, type ActiveSession } from '../platform/session/model';
import { sessionRequest } from '../platform/session/request';
import type { ExtensionContribution, PluginDefinition, ViewLoader, WebModule, WebPlugin } from './contracts';

import { pluginUiSlots, type ActivateFrontendPlugin, type FrontendPluginHost, type PluginUiSlot, type PluginUiSlotName } from '@kuroko/plugin-sdk';

type PluginModule = { activate?: ActivateFrontendPlugin };
function localized(value: unknown): value is PluginLocalizedText {
  if (!value || typeof value !== 'object') return false;
  const text = value as Record<string, unknown>;
  return typeof text.ru === 'string' && text.ru.length > 0 && text.ru.length <= 100 &&
    typeof text.en === 'string' && text.en.length > 0 && text.en.length <= 100;
}
const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value);

function registerUiSlot(pluginId: string, entry: PluginUiSlot): ExtensionContribution<PluginUiSlotName> {
  if (!entry || typeof entry.slot !== 'string' || !Object.hasOwn(pluginUiSlots, entry.slot) || !validId(entry.id) ||
    typeof entry.View !== 'function' || (entry.order !== undefined && !Number.isSafeInteger(entry.order)) ||
    (entry.slot === 'chat.tabs' && !localized(entry.title))) throw new Error('Invalid plugin UI slot');
  // The contribution kind preserves the correspondence between the view and the slot context.
  return { ...entry, kind: entry.slot, id: `${pluginId}.ui-slot.${entry.slot}.${entry.id}`, order: entry.order ?? 100 } as ExtensionContribution<PluginUiSlotName>;
}

export function externalPluginDefinition(installed: InstalledFrontendPlugin, scope: Scope, disposers: Map<string, () => void>): PluginDefinition {
  const { manifest, sha256 } = installed;
  return {
    id: manifest.id, name: manifest.name, description: manifest.description, details: manifest.details, source: 'external', installed,
    dependsOn: manifest.dependencies,
    async load() {
      if (manifest.manifestVersion === 3) {
        const messages = readLocaleMessages(await api(`/frontend-plugins/${encodeURIComponent(manifest.id)}/locale/${sha256}`, { timeoutMs: 5000 }));
        if (!messages) throw new Error('Invalid locale pack dictionary');
        return { id: manifest.id, name: manifest.name, description: manifest.description, modules: [{ id: `${manifest.id}.module`, contributions: [{
          kind: 'i18n.locale', id: `i18n.locale.${manifest.locale.code}`, order: 100, locale: manifest.locale, messages,
        }] }] } satisfies WebPlugin;
      }
      const url = `/api/frontend-plugins/${encodeURIComponent(manifest.id)}/code/${sha256}`;
      const localDisposers: Array<() => void> = [];
      let cancelled = false;
      let pluginDispose: (() => void) | undefined;
      const dispose = () => {
        if (cancelled) return;
        cancelled = true;
        for (const stop of localDisposers) stop();
        pluginDispose?.();
      };
      disposers.set(manifest.id, dispose);
      const imported: PluginModule = await import(/* @vite-ignore */ url);
      if (cancelled) throw new Error('Plugin activation was cancelled');
      if (typeof imported.activate !== 'function') throw new Error('Plugin has no activate function');
      const host: FrontendPluginHost = {
        react: React,
        ui: { ActionIcon, Button, TextInput, Textarea, Switch, Select, Stack, Group, Alert, Modal },
        useLocale: () => useUnit($builtinLocale),
        useInterfaceLocale: () => useUnit($interfaceLocale),
        async request(path, options) {
          if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) throw new Error('Invalid API path');
          const session = scope.getState($activeSession);
          if (!session) throw new Error('No active session');
          try { return await sessionRequest(session, path, options); }
          catch (error) { scopeBindError({ session, error }); throw error; }
        },
        notify(message) {
          if (typeof message !== 'string' || message.length > 500) throw new Error('Invalid notification');
          notifications.show({ message, autoClose: 5000 });
        },
        on(event, listener) {
          if (cancelled) throw new Error('Plugin activation was cancelled');
          if (typeof listener !== 'function') throw new Error('Invalid listener');
          let stop: () => void;
          if (event === 'session.started') stop = createWatch({ unit: sessionStarted, scope, fn: ({ user }) => listener({ user } as never) });
          else if (event === 'session.ended') stop = createWatch({ unit: sessionEnded, scope, fn: () => listener(undefined as never) });
          else if (event === 'data.changed') {
            const handler = (e: Event) => {
              const detail = (e as CustomEvent<{ session: ActiveSession; domain: string }>).detail;
              if (detail && scope.getState($activeSession) === detail.session) listener({ domain: detail.domain } as never);
            };
            window.addEventListener('kuroko:data-changed', handler);
            stop = () => window.removeEventListener('kuroko:data-changed', handler);
          } else throw new Error('Unknown event');
          localDisposers.push(stop);
          return stop;
        },
      };
      const scopeBindError = (params: { session: ActiveSession; error: unknown }) => {
        // Dispatch failures in the owning scope rather than mutating another session.
        scopeBindFailure(params);
      };
      const scopeBindFailure = scopeBind(protectedRequestFailed, { scope });
      try {
        const result = await imported.activate(host);
        if (cancelled) { if (typeof result?.dispose === 'function') result.dispose(); throw new Error('Plugin activation was cancelled'); }
        if (typeof result?.dispose === 'function') pluginDispose = result.dispose;
        if (!result || typeof result !== 'object' || (result.actions !== undefined && !Array.isArray(result.actions)) ||
          (result.chatActions !== undefined && !Array.isArray(result.chatActions)) ||
          (result.slots !== undefined && !Array.isArray(result.slots)) ||
          (result.screens !== undefined && !Array.isArray(result.screens)) || (result.settings !== undefined && !Array.isArray(result.settings)) ||
          (result.inputs !== undefined && (!installed.managedByServer || !Array.isArray(result.inputs))) ||
          (result.presentations !== undefined && !Array.isArray(result.presentations)) || (result.dispose !== undefined && typeof result.dispose !== 'function')) throw new Error('Invalid plugin contributions');
        const contributions: WebModule['contributions'][number][] = [];
        const views: Record<string, ViewLoader> = {};
        for (const entry of result.slots ?? []) contributions.push(registerUiSlot(manifest.id, entry));
        for (const action of result.actions ?? []) {
          if (!validId(action.id) || !localized(action.label) || typeof action.run !== 'function') throw new Error('Invalid plugin action');
          contributions.push({ kind: 'chat.message.actions', id: `${manifest.id}.action.${action.id}`, label: action.label, order: 100, run: action.run });
        }
        for (const action of result.chatActions ?? []) {
          if (!action || !validId(action.id) || !localized(action.label) ||
            (action.surfaces !== undefined && (!Array.isArray(action.surfaces) || !action.surfaces.length ||
              action.surfaces.some((surface) => surface !== 'chat' && surface !== 'history' && surface !== 'composer-menu')))) throw new Error('Invalid plugin chat action');
          const entry = { kind: 'chat.actions' as const, id: `${manifest.id}.chat-action.${action.id}`, order: 100,
            label: action.label, surfaces: action.surfaces };
          if (typeof action.View === 'function' && action.run === undefined) contributions.push({ ...entry, View: action.View });
          else if (typeof action.run === 'function' && action.View === undefined) contributions.push({ ...entry, run: action.run });
          else throw new Error('Invalid plugin chat action handler');
        }
        for (const screen of result.screens ?? []) {
          if (!validId(screen.id) || !localized(screen.title) || typeof screen.View !== 'function') throw new Error('Invalid plugin screen');
          const id = `${manifest.id}.screen.${screen.id}`;
          contributions.push({ kind: 'workspace.screen', id, label: screen.title, route: `#plugin-${manifest.id}-${screen.id}`, order: 80 });
          views[id] = async () => ({ default: screen.View });
        }
        for (const tab of result.settings ?? []) {
          if (!tab || !validId(tab.id) || !localized(tab.title) || typeof tab.View !== 'function' ||
            (tab.pluginOnly !== undefined && typeof tab.pluginOnly !== 'boolean')) throw new Error('Invalid plugin settings tab');
          const id = `${manifest.id}.settings.${tab.id}`;
          contributions.push({ kind: 'settings.tab', id, key: `${manifest.id}.${tab.id}`, label: tab.title, order: 80, pluginOnly: tab.pluginOnly });
          views[id] = async () => ({ default: tab.View });
        }
        for (const input of result.inputs ?? []) {
          if (!validId(input.id) || !localized(input.label) || !['manual', 'manual-hidden', 'automatic'].includes(input.mode) ||
            (input.Icon !== undefined && typeof input.Icon !== 'function')) throw new Error('Invalid input transform');
          contributions.push({ kind: 'chat.composer.input', id: `${manifest.id}.${input.id}`, order: 100,
            label: input.label, mode: createStore<ChatInputMode>(input.mode), Icon: input.Icon ?? Pencil });
        }
        for (const presentation of result.presentations ?? []) {
          if (!presentation || !validId(presentation.id) || typeof presentation.View !== 'function' ||
            (presentation.label !== undefined && !localized(presentation.label))) throw new Error('Invalid message presentation');
          contributions.push({ kind: 'chat.message.presentation', id: `${manifest.id}.presentation.${presentation.id}`, order: 100,
            label: presentation.label ?? manifest.name, View: presentation.View });
        }
        return { id: manifest.id, name: manifest.name, description: manifest.description, modules: [{ id: `${manifest.id}.module`, contributions, views }] } satisfies WebPlugin;
      } catch (error) {
        dispose();
        throw error;
      }
    },
  };
}
