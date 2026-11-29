import { allSettled, createStore, fork } from 'effector';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { variableDrafts, type VariableDraft } from './variableDraft';
import { createVariableEditor } from './variableEditor';

test('keeps settings in the form until they pass validation and are applied to the card', async () => {
  const initial = variableDrafts([{ name: 'sex', value: 'female', options: ['female', 'male'] }]);
  const $variables = createStore<VariableDraft[]>(initial);
  const editor = createVariableEditor($variables);
  $variables.on(editor.changed, (_, variables) => variables);
  const scope = fork();

  await allSettled(editor.open, { scope, params: {} });
  await allSettled(editor.patch, { scope, params: { name: 'sex' } });
  await allSettled(editor.submit, { scope });
  assert.equal(scope.getState(editor.$form)?.error, 'duplicateName');
  assert.deepEqual(scope.getState($variables), initial);

  await allSettled(editor.patch, { scope, params: { name: 'mood', format: 'list', options: 'calm\nalert' } });
  await allSettled(editor.submit, { scope });
  assert.equal(scope.getState(editor.$form), null);
  const added = scope.getState($variables)[1]!;
  assert.equal(added.name, 'mood');
  assert.equal(added.source, 'calm');

  await allSettled(editor.open, { scope, params: { id: added.id } });
  await allSettled(editor.patch, { scope, params: { name: 'new_name' } });
  await allSettled(editor.close, { scope });
  assert.deepEqual(scope.getState($variables)[1], added);
});
