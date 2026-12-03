import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppUpdateCheck } from '@kuroko/contracts/appUpdates';
import { allSettled, fork } from 'effector';
import { $activeSession, sessionEndRequested, sessionUserReceived } from '../../platform/session/model';
import { browserStorageChanged } from '../../shared/browser/preferences';
import { writeBrowserStorageFx } from '../../shared/browser/storage';
import {
  $updateCheck, $updateNoticeVersion, automaticUpdateChecksChanged, checkAppUpdateFx, updateCheckRequested,
  updateNoticeClosed, updateNoticeIgnored, updatesInitialized,
} from './model';

const user = { id: 1, username: 'tester' };
const release = (version: string): AppUpdateCheck => ({
  status: 'available', version, notes: 'Release notes', url: `https://example.com/releases/v${version}`,
});

test('checks when the session starts, and allows manual checks with automatic checks turned off', async () => {
  const requests: boolean[] = [];
  const scope = fork({ handlers: [[checkAppUpdateFx, ({ automatic }: Parameters<typeof checkAppUpdateFx>[0]) => {
    requests.push(automatic);
    return release('0.3.0');
  }]] });
  await allSettled(updatesInitialized, { scope });
  await allSettled(sessionUserReceived, { scope, params: user });
  assert.deepEqual(requests, [true]);
  assert.equal(scope.getState($updateNoticeVersion), '0.3.0');
  assert.deepEqual(scope.getState($updateCheck).result, release('0.3.0'));

  await allSettled(automaticUpdateChecksChanged, { scope, params: false });
  await allSettled(sessionEndRequested, { scope, params: { session: scope.getState($activeSession)! } });
  await allSettled(sessionUserReceived, { scope, params: user });
  assert.deepEqual(requests, [true]);
  await allSettled(updateCheckRequested, { scope });
  assert.deepEqual(requests, [true, false]);
  assert.equal(scope.getState($updateNoticeVersion), null);
  assert.deepEqual(scope.getState($updateCheck).result, release('0.3.0'));
});

test('dismisses for the current session or persists the ignored version without hiding a newer one', async () => {
  let version = '0.3.0';
  const writes: { key: string; value: string }[] = [];
  const scope = fork({ handlers: [
    [checkAppUpdateFx, () => release(version)],
    [writeBrowserStorageFx, (write: Parameters<typeof writeBrowserStorageFx>[0]) => { writes.push(write); }],
  ] });
  await allSettled(updatesInitialized, { scope });
  await allSettled(sessionUserReceived, { scope, params: user });
  await allSettled(updateNoticeClosed, { scope });
  assert.equal(scope.getState($updateNoticeVersion), null);
  assert.equal(writes.length, 0);

  async function restart() {
    await allSettled(sessionEndRequested, { scope, params: { session: scope.getState($activeSession)! } });
    await allSettled(sessionUserReceived, { scope, params: user });
  }
  await restart();
  assert.equal(scope.getState($updateNoticeVersion), '0.3.0');
  await allSettled(updateNoticeIgnored, { scope });
  assert.deepEqual(writes, [{ key: 'kuroko-ignored-app-updates', value: '0.3.0' }]);
  await restart();
  assert.equal(scope.getState($updateNoticeVersion), null);
  assert.deepEqual(scope.getState($updateCheck).result, release('0.3.0'));
  version = '0.4.0';
  await restart();
  assert.equal(scope.getState($updateNoticeVersion), '0.4.0');
  await allSettled(browserStorageChanged, { scope, params: { key: writes[0]!.key, value: '0.3.0,0.4.0' } });
  assert.equal(scope.getState($updateNoticeVersion), null);
});
