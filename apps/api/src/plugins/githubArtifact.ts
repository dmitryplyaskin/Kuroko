import { CodedError } from '@kuroko/contracts/errors';
import { readGitHubReleaseAsset } from '@kuroko/contracts/githubRelease';
import { gitHubApiHeaders, readGitHubText, type GitHubRequest } from '../http/github';

export type { GitHubRequest } from '../http/github';

const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
type ReleaseAsset = NonNullable<ReturnType<typeof readGitHubReleaseAsset>>;

function secureUrl(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash;
}

export async function readGitHubPluginArtifact(source: string, limit: number, request: GitHubRequest = fetch, signal = AbortSignal.timeout(30_000)) {
  const release = readGitHubReleaseAsset(source);
  if (!release) throw new Error('Use an HTTPS GitHub Release URL for a JSON asset pinned to a tag');
  let url = new URL(release.url);
  for (let redirect = 0; redirect <= 3; redirect++) {
    let response: Response;
    try { response = await request(url, { redirect: 'manual', signal }); }
    catch { throw new Error('GitHub asset request failed'); }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');
      await response.body?.cancel();
      const target: URL | null = location ? URL.parse(location, url.href) : null;
      if (!target || !secureUrl(target) || !assetHosts.has(target.hostname)) throw new Error('Unexpected GitHub asset redirect');
      url = target;
      continue;
    }
    return readGitHubText(response, limit, signal);
  }
  throw new Error('Too many GitHub asset redirects');
}

export function isSameGitHubReleaseAsset(left: ReleaseAsset, right: ReleaseAsset) {
  return left.owner === right.owner && left.repo === right.repo && left.asset === right.asset;
}

export function comparePluginVersions(candidate: string, current: string) {
  const previous = current.split('.').map(BigInt);
  for (const [index, part] of candidate.split('.').entries()) {
    const difference = BigInt(part) - previous[index]!;
    if (difference !== 0n) return difference > 0n ? 1 : -1;
  }
  return 0;
}

export async function findLatestGitHubAsset(source: ReleaseAsset, request: GitHubRequest, signal: AbortSignal) {
  const url = new URL(`https://api.github.com/repos/${source.owner}/${source.repo}/releases/latest`);
  const response = await request(url, { redirect: 'manual', signal, headers: gitHubApiHeaders });
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  const release = JSON.parse(await readGitHubText(response, 2 * 1024 * 1024, signal)) as {
    tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: unknown;
  } | null;
  if (typeof release?.tag_name !== 'string' || release.draft !== false || release.prerelease !== false || !Array.isArray(release.assets)) {
    throw new Error('Invalid GitHub release response');
  }
  const asset = release.assets.find((entry: unknown) => entry && typeof entry === 'object' && 'name' in entry && entry.name === source.asset) as
    { browser_download_url?: unknown } | undefined;
  const candidate = readGitHubReleaseAsset(asset?.browser_download_url);
  if (!candidate || candidate.tag !== release.tag_name || !isSameGitHubReleaseAsset(source, candidate)) {
    throw new CodedError('plugin_github_asset_missing');
  }
  return candidate;
}
