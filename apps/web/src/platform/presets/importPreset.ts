import { presetNameLimit, type Preset } from '@kuroko/contracts/presets';
import { ApiError } from '../../shared/http/api';

export async function importNamedPreset<T>(name: string, presets: readonly Preset[], signal: AbortSignal, create: (name: string) => Promise<T>) {
  const taken = new Set(presets.map((preset) => preset.name));
  for (let copy = 1; ; copy++) {
    signal.throwIfAborted();
    const suffix = copy === 1 ? '' : ` (${copy})`;
    const candidate = name.slice(0, presetNameLimit - suffix.length).toWellFormed().trimEnd() + suffix;
    if (taken.has(candidate)) continue;
    try {
      return await create(candidate);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'preset_name_taken') throw error;
    }
  }
}
