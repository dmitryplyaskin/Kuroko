import type { PluginUiSlotContexts } from '@kuroko/plugin-sdk';
import { UiSlot } from '../../modules/UiSlot';
import classes from './Library.module.css';

export function LibraryToolbarSlot(context: PluginUiSlotContexts['library.toolbar']) {
  return <UiSlot name="library.toolbar" className={classes['library-toolbar-slot']} inline context={context} />;
}

export function LibraryItemSlot(context: PluginUiSlotContexts['library.item']) {
  return <UiSlot name="library.item" className={classes['library-item-slot']} inline context={context} />;
}

export function LibraryItemActionsSlot(context: PluginUiSlotContexts['library.item.actions']) {
  return <UiSlot name="library.item.actions" className={classes['library-item-actions-slot']} inline context={context} />;
}

export function LibraryEditorSlot(context: PluginUiSlotContexts['library.editor']) {
  return <UiSlot key={context.id} name="library.editor" className={classes['library-editor-slot']} context={context} />;
}

export function LibraryEditorActionsSlot(context: PluginUiSlotContexts['library.editor.actions']) {
  return <UiSlot key={context.id} name="library.editor.actions" inline className={classes['library-editor-actions-slot']} context={context} />;
}
