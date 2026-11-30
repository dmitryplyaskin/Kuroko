import { createContext, useContext, type ReactNode } from 'react';
import type { ExtensionKind } from './contracts';
import type { ModuleRegistry } from './registry';

type PluginsContextValue = { plugins: ModuleRegistry['plugins']; hasUnsavedChanges: boolean; installationEnabled: boolean };

const PluginsContext = createContext<PluginsContextValue>({ plugins: [], hasUnsavedChanges: false, installationEnabled: false });

const ExtensionsContext = createContext<ModuleRegistry['getExtensions'] | null>(null);

export function ModuleExtensionsProvider({ registry, children, hasUnsavedChanges = false }: { registry: ModuleRegistry; children: ReactNode; hasUnsavedChanges?: boolean }) {
  return <PluginsContext value={{ plugins: registry.plugins, hasUnsavedChanges, installationEnabled: registry.policy.mode === 'enabled' }}><ExtensionsContext value={registry.getExtensions}>{children}</ExtensionsContext></PluginsContext>;
}

export function useModuleExtensions<K extends ExtensionKind>(kind: K) {
  return useContext(ExtensionsContext)?.(kind) ?? [];
}

export function usePlugins() {
  return useContext(PluginsContext);
}
