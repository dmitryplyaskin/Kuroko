import type { AppUpdateCheck } from '@kuroko/contracts/appUpdates';
import { version as installedVersion } from '../../../../package.json';
import { gitHubApiHeaders, readGitHubText, type GitHubRequest } from '../http/github';

const repository = 'dmitryplyaskin/Kuroko';
const releaseTag = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const cacheDurationMs = 5 * 60 * 1000;

export function createAppUpdateCheck(request: GitHubRequest = fetch, currentVersion = installedVersion) {
  let cached: { result: AppUpdateCheck; expiresAt: number } | undefined;
  let pending: Promise<AppUpdateCheck> | undefined;

  async function load(): Promise<AppUpdateCheck> {
    const signal = AbortSignal.timeout(8000);
    const url = new URL(`https://api.github.com/repos/${repository}/releases/latest`);
    const response = await request(url, { redirect: 'manual', signal, headers: gitHubApiHeaders });
    if (response.status === 404) {
      await response.body?.cancel();
      return { status: 'no_release' };
    }

    const release = JSON.parse(await readGitHubText(response, 2 * 1024 * 1024, signal)) as {
      tag_name?: unknown; draft?: unknown; prerelease?: unknown; body?: unknown;
    } | null;
    const tag = release?.tag_name;
    const version = typeof tag === 'string' ? releaseTag.exec(tag)?.[1] : undefined;
    if (!version || release?.draft !== false || release.prerelease !== false) throw new Error('Invalid release metadata');
    if (Bun.semver.order(version, currentVersion) <= 0) return { status: 'up_to_date' };

    return {
      status: 'available',
      version,
      notes: typeof release.body === 'string' ? release.body : '',
      url: `https://github.com/${repository}/releases/tag/${tag}`,
    };
  }

  return function check() {
    if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.result);
    pending ??= load().then((result) => {
      cached = { result, expiresAt: Date.now() + cacheDurationMs };
      return result;
    }).finally(() => { pending = undefined; });
    return pending;
  };
}
