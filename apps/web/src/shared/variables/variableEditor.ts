import { isVariableName, readVariables, variableLimit } from '@kuroko/contracts/variables';
import { createEvent, createStore, sample, type Store } from 'effector';
import { newLocalId } from '../browser/id';
import { parseVariableDrafts, variableOptions, type VariableDraft } from './variableDraft';

type VariableError = 'name' | 'duplicateName' | 'options' | 'value';
type VariableForm = { draft: VariableDraft; isNew: boolean; error?: VariableError; removing?: true };

export function createVariableEditor($variables: Store<VariableDraft[]>, allowFixed = false) {
  const open = createEvent<{ id?: string; field?: string }>();
  const close = createEvent();
  const patch = createEvent<Partial<Omit<VariableDraft, 'id'>>>();
  const submit = createEvent();
  const confirmRemoval = createEvent<boolean>();
  const remove = createEvent();
  const choose = createEvent<{ id: string; value: string }>();
  const $form = createStore<VariableForm | null>(null)
    .on(patch, (form, change) => form && { ...form, draft: { ...form.draft, ...change }, error: undefined })
    .on(confirmRemoval, (form, removing) => form && { ...form, removing: removing ? true : undefined })
    .reset(close);

  const opened = sample({
    clock: open, source: $variables,
    fn: (variables, { id, field }): VariableForm | null => {
      if (id === undefined) {
        if (variables.length >= variableLimit) return null;
        return { isNew: true, draft: { id: newLocalId(), name: '', format: 'text', source: '', options: '', fixed: false } };
      }
      const draft = variables.find((variable) => variable.id === id);
      if (!draft) return null;
      return { draft, isNew: false, error: field?.endsWith('/name') ? 'name' : field?.endsWith('/options') ? 'options' : field ? 'value' : undefined };
    },
  });
  $form.on(opened, (_, form) => form);

  const validated = sample({
    clock: submit, source: { form: $form, variables: $variables },
    filter: ({ form }) => form !== null && !form.removing,
    fn: ({ form, variables }): VariableDraft[] | VariableError => {
      const { draft, isNew } = form!;
      const name = draft.name.trim();
      if (!isVariableName(name)) return 'name';
      if (variables.some((variable) => variable.id !== draft.id && variable.name.trim() === name)) return 'duplicateName';
      const next = { ...draft, name, source: draft.format === 'list' ? selectedVariableOption(draft) ?? '' : draft.source };
      const parsed = parseVariableDrafts([next]);
      if ('field' in parsed) return 'value';
      const result = readVariables(parsed.variables, allowFixed);
      if ('field' in result) return result.field.endsWith('/options') ? 'options' : 'value';
      return isNew ? [...variables, next] : variables.map((variable) => variable.id === next.id ? next : variable);
    },
  });
  $form.on(validated, (form, result) => typeof result === 'string' && form ? { ...form, error: result } : null);

  const removed = sample({
    clock: remove, source: { form: $form, variables: $variables },
    filter: ({ form }) => !!form?.removing && !form.isNew,
    fn: ({ form, variables }) => variables.filter((variable) => variable.id !== form!.draft.id),
  });
  $form.reset(removed);
  const changed = createEvent<VariableDraft[]>();
  sample({ clock: validated.filterMap((result) => Array.isArray(result) ? result : undefined), target: changed });
  sample({ clock: removed, target: changed });
  sample({
    clock: choose, source: $variables,
    filter: (variables, { id, value }) => variables.some((variable) => variable.id === id && variable.format === 'list' && variableOptions(variable.options).includes(value)),
    fn: (variables, { id, value }) => variables.map((variable) => variable.id === id ? { ...variable, source: value } : variable),
    target: changed,
  });
  return { $form, open, close, patch, submit, confirmRemoval, remove, choose, changed };
}

export function selectedVariableOption({ options, source }: Pick<VariableDraft, 'options' | 'source'>) {
  const choices = variableOptions(options);
  return choices.includes(source) ? source : choices[0];
}
