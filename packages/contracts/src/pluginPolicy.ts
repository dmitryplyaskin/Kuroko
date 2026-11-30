export const pluginPolicyModes = ['disabled', 'allowlist', 'enabled'] as const;
export type PluginPolicyMode = (typeof pluginPolicyModes)[number];
export type PluginPolicy = { mode: PluginPolicyMode; allowlist: string[] };

export function isPluginId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(value);
}

export function isPluginPolicy(value: unknown): value is PluginPolicy {
  if (!value || typeof value !== 'object') return false;
  const policy = value as Partial<PluginPolicy>;
  return pluginPolicyModes.some((mode) => mode === policy.mode) && Array.isArray(policy.allowlist)
    && policy.allowlist.every(isPluginId);
}

export function permitsExternalPlugin(policy: PluginPolicy, id: string): boolean {
  return policy.mode === 'enabled' || (policy.mode === 'allowlist' && policy.allowlist.includes(id));
}
