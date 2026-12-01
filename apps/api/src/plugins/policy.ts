import { CodedError } from '@kuroko/contracts/errors';
import { isPluginId, pluginPolicyModes, type PluginPolicy, type PluginPolicyMode } from '@kuroko/contracts/pluginPolicy';

export function readPluginPolicy(env: NodeJS.ProcessEnv): PluginPolicy {
  return readPolicy(env, 'KUROKO_EXTERNAL_PLUGINS', 'KUROKO_PLUGIN_ALLOWLIST');
}

export function readServerPluginPolicy(env: NodeJS.ProcessEnv): PluginPolicy {
  return readPolicy(env, 'KUROKO_EXTERNAL_SERVER_PLUGINS', 'KUROKO_SERVER_PLUGIN_ALLOWLIST');
}

function readPolicy(env: NodeJS.ProcessEnv, modeVariable: string, allowlistVariable: string): PluginPolicy {
  const mode = env[modeVariable] ?? 'disabled';
  if (!pluginPolicyModes.some((item) => item === mode)) {
    throw new CodedError('config_plugin_policy_invalid', { variable: modeVariable });
  }
  const raw = env[allowlistVariable]?.trim() ?? '';
  const ids = raw ? raw.split(',').map((id) => id.trim()) : [];
  if (ids.some((id) => !isPluginId(id))) {
    throw new CodedError('config_plugin_allowlist_invalid', { variable: allowlistVariable });
  }
  return { mode: mode as PluginPolicyMode, allowlist: [...new Set(ids)] };
}
