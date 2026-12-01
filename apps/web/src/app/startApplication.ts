import { scopeBind, type Scope } from 'effector';
import type { ModuleRegistry } from '../modules/registry';
import { appStarted } from '../platform/lifecycle';
import { localePacksRegistered } from '../shared/i18n/i18n';

export function startApplication(registry: ModuleRegistry, scope: Scope) {
  scopeBind(localePacksRegistered, { scope })(registry.getExtensions('i18n.locale'));
  registry.initialize(scope);
  scopeBind(appStarted, { scope })();
}
