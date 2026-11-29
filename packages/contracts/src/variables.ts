import type { JsonValue } from './llm';

export type Variable = { name: string; value: JsonValue; format?: 'json'; options?: string[]; fixed?: true };
export const variableLimit = 100;
export const variableValueLimit = 16_000;

export function variableFormat(variable: Variable) {
  if (variable.options) return 'list';
  return variable.format === 'json' || typeof variable.value !== 'string' ? 'json' : 'text';
}

export function acceptsVariableValue(variable: Variable, value: JsonValue): boolean {
  if (variable.options) return typeof value === 'string' && variable.options.includes(value);
  return variableFormat(variable) === 'json' || typeof value === 'string';
}

export function isVariableName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z_][a-zA-Z_0-9]{0,63}$/.test(value);
}

export function isVariableValue(value: unknown): value is JsonValue {
  function valid(item: unknown, depth: number): boolean {
    if (typeof item === 'string') return item.isWellFormed();
    if (typeof item === 'number') return Number.isFinite(item);
    if (item === null || typeof item === 'boolean') return true;
    if (typeof item !== 'object' || depth === 12) return false;
    if (Array.isArray(item)) return item.every((child) => valid(child, depth + 1));
    return Object.entries(item).every(([key, child]) => key.isWellFormed() && valid(child, depth + 1));
  }
  return valid(value, 0) && JSON.stringify(value).length <= variableValueLimit;
}

export function readVariables(value: unknown, allowFixed = false): { variables: Variable[] } | { field: string } {
  if (!Array.isArray(value) || value.length > variableLimit) return { field: '/variables' };
  const names = new Set<string>();
  const variables: Variable[] = [];
  for (const [index, item] of value.entries()) {
    const path = `/variables/${index}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item) ||
      Object.keys(item).some((key) => !['name', 'value', 'format', 'options', 'fixed'].includes(key)) ||
      !isVariableName(item.name) || names.has(item.name)) return { field: `${path}/name` };
    if (!isVariableValue(item.value) || (item.format !== undefined && item.format !== 'json') ||
        (item.fixed !== undefined && (!allowFixed || item.fixed !== true))) return { field: `${path}/value` };
    const options: unknown = item.options;
    if (options !== undefined) {
      if (item.format !== undefined || !Array.isArray(options) || !options.length ||
          !options.every((option: unknown): option is string => typeof option === 'string' && !!option && option === option.trim() && !/[\r\n]/.test(option) && option.isWellFormed()) ||
          new Set(options).size !== options.length || JSON.stringify(options).length > variableValueLimit) return { field: `${path}/options` };
      if (typeof item.value !== 'string' || !options.includes(item.value)) return { field: `${path}/value` };
    }
    names.add(item.name);
    variables.push({ name: item.name, value: item.value, ...(item.format && { format: item.format }),
      ...(options && { options }), ...(item.fixed === true && { fixed: true }) });
  }
  return { variables };
}
