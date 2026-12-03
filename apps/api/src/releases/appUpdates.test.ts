import { expect, test } from 'bun:test';
import { createAppUpdateCheck } from './appUpdates';

function release(tag_name: string, body = '') {
  return Response.json({ tag_name, body, draft: false, prerelease: false, html_url: 'https://example.com' });
}

test('returns notes for a newer stable release and constructs the official GitHub link', async () => {
  const check = createAppUpdateCheck(async (url, init) => {
    expect(url.href).toBe('https://api.github.com/repos/dmitryplyaskin/Kuroko/releases/latest');
    expect(init.redirect).toBe('manual');
    return release('v0.10.0', '## New features');
  }, '0.9.0');
  expect(await check()).toEqual({ status: 'available', version: '0.10.0', notes: '## New features',
    url: 'https://github.com/dmitryplyaskin/Kuroko/releases/tag/v0.10.0' });
});

test('reports no update when the installed version is equal or ahead and distinguishes missing releases', async () => {
  const same = createAppUpdateCheck(async () => release('v0.1.0'), '0.1.0');
  const newer = createAppUpdateCheck(async () => release('v0.1.0'), '0.2.0');
  const missing = createAppUpdateCheck(async () => new Response(null, { status: 404 }), '0.1.0');
  expect(await same()).toEqual({ status: 'up_to_date' });
  expect(await newer()).toEqual({ status: 'up_to_date' });
  expect(await missing()).toEqual({ status: 'no_release' });
});

test('shares simultaneous checks and caches successful results', async () => {
  let calls = 0;
  const check = createAppUpdateCheck(async () => {
    calls += 1;
    return release('v0.1.0');
  }, '0.1.0');
  await Promise.all([check(), check()]);
  await check();
  expect(calls).toBe(1);
});

test('allows retry after GitHub rejects a request or returns an invalid release', async () => {
  const responses = [new Response(null, { status: 429 }), release('v0.2.0-beta.1'), release('v0.2.0')];
  const check = createAppUpdateCheck(async () => responses.shift()!, '0.1.0');
  await expect(check()).rejects.toThrow();
  await expect(check()).rejects.toThrow();
  expect(await check()).toMatchObject({ status: 'available', version: '0.2.0' });
});
