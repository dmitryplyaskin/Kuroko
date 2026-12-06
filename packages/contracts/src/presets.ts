export type Preset = { id: string; name: string };
export type RevisionedPreset = Preset & { revision: number };
export type DeletePresetRequest = Pick<RevisionedPreset, 'revision'>;

export type PresetManagementAction =
  | { kind: 'apply'; id: string }
  | ({ kind: 'delete'; id: string } & DeletePresetRequest)
  | { kind: 'rename' | 'copy'; id: string; name: string };

export type PresetAction = PresetManagementAction
  | { kind: 'create'; name: string }
  | { kind: 'update'; id: string };

export function isPresetRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export const presetNameLimit = 120;

export function readPresetName(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const name = value.trim().normalize();
  if (name && name.length <= presetNameLimit && name.isWellFormed() && !/[\p{Cc}]/u.test(name)) return name;
}
