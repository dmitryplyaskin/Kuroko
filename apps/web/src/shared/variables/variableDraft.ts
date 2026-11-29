import { variableFormat, type Variable } from '@kuroko/contracts/variables';
import { newLocalId } from '../browser/id';

export type VariableDraft = {
  id: string; name: string; source: string; format: 'text' | 'json' | 'list'; options: string; fixed: boolean;
};

export function variableOptions(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function variableDrafts(variables: Variable[] = []): VariableDraft[] {
  return variables.map((variable) => {
    const { name, value, options, fixed } = variable;
    const format = variableFormat(variable);
    return { id: newLocalId(), name, format, source: format === 'json' ? JSON.stringify(value) : String(value), options: options?.join('\n') ?? '', fixed: Boolean(fixed) };
  });
}

export function variableDraftsEqual(baseline: VariableDraft[], draft: VariableDraft[]) {
  return baseline.length === draft.length && draft.every(({ name, source, format, options, fixed }, index) => {
    const initial = baseline[index]!;
    return name === initial.name && source === initial.source && format === initial.format && options === initial.options && fixed === initial.fixed;
  });
}

export function parseVariableDrafts(drafts: VariableDraft[]): { variables: Variable[] } | { field: string } {
  const variables: Variable[] = [];
  for (const [index, { name, source, format, options, fixed }] of drafts.entries()) {
    try {
      const value = format === 'json' ? JSON.parse(source) : source;
      variables.push({ name: name.trim(), value, ...(format === 'json' && typeof value === 'string' && { format }),
        ...(format === 'list' && { options: variableOptions(options) }), ...(fixed && { fixed: true }) });
    } catch {
      return { field: `/variables/${index}/value` };
    }
  }
  return { variables };
}
