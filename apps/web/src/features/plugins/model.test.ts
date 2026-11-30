import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDisabledPlugins } from './model';

test('stored disabled plugin IDs tolerate invalid data and remove duplicates', () => {
  assert.deepEqual(parseDisabledPlugins(null), []);
  assert.deepEqual(parseDisabledPlugins('{'), []);
  assert.deepEqual(parseDisabledPlugins('{"id":"x"}'), []);
  assert.deepEqual(parseDisabledPlugins('["one",42,"one","two"]'), ['one', 'two']);
});
