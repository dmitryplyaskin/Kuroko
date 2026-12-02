import type { PluginUiSlotName, PluginUiSlotProps, PluginUiSlotView } from '@kuroko/plugin-sdk';
import { Suspense, type ComponentType, type ReactNode } from 'react';
import type { ExtensionContribution } from './contracts';
import { useModuleExtensions } from './ModuleExtensions';
import { ViewErrorBoundary } from './ViewErrorBoundary';
import classes from './UiSlot.module.css';

type SlotContributions = { [Name in PluginUiSlotName]: PluginUiSlotView<Name> };

declare module './contracts' {
  interface ExtensionContributions extends SlotContributions {}
}

export function UiSlotView<Name extends PluginUiSlotName>({ name, entry, context, fallback = null, loading = null }: PluginUiSlotProps<Name> & {
  name: Name;
  entry: { id: string; View: ComponentType<PluginUiSlotProps<Name>> };
  fallback?: ReactNode;
  loading?: ReactNode;
}) {
  const { id, View } = entry;
  return <ViewErrorBoundary fallback={fallback} onError={(error) => console.error('plugin_ui_slot_failed', { slot: name, id, error })}>
    <Suspense fallback={loading}><View context={context} /></Suspense>
  </ViewErrorBoundary>;
}

export function UiSlot<Name extends Exclude<PluginUiSlotName, 'chat.tabs'>>({ name, context, inline, className }: PluginUiSlotProps<Name> & {
  name: Name;
  inline?: boolean;
  className?: string;
}) {
  // The registry indexes entries by the same name used to select their context.
  const entries = useModuleExtensions(name) as readonly (ExtensionContribution<Name> & { View: ComponentType<PluginUiSlotProps<Name>> })[];
  if (!entries.length) return null;
  return <div className={[classes.slot, inline && classes.inline, className].filter(Boolean).join(' ')} data-plugin-slot={name}>
    {entries.map((entry) => <div className={classes.entry} key={entry.id}>
      <UiSlotView name={name} entry={entry} context={context} />
    </div>)}
  </div>;
}
