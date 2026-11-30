import { CodedError } from '@kuroko/contracts/errors';
import { isPluginId, pluginPolicyModes, type PluginPolicy, type PluginPolicyMode } from '@kuroko/contracts/pluginPolicy';

export function readPluginPolicy(env: NodeJS.ProcessEnv): PluginPolicy {
  const mode = env.KUROKO_EXTERNAL_PLUGINS ?? 'disabled';
  if (!pluginPolicyModes.some((item) => item === mode)) {
    throw new CodedError('config_plugin_policy_invalid', { variable: 'KUROKO_EXTERNAL_PLUGINS' });
  }
  const raw = env.KUROKO_PLUGIN_ALLOWLIST?.trim() ?? '';
  const ids = raw ? raw.split(',').map((id) => id.trim()) : [];
  if (ids.some((id) => !isPluginId(id))) {
    throw new CodedError('config_plugin_allowlist_invalid', { variable: 'KUROKO_PLUGIN_ALLOWLIST' });
  }
  return { mode: mode as PluginPolicyMode, allowlist: [...new Set(ids)] };
}
