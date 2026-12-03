import { CodedError } from '@kuroko/contracts/errors';
import { readGitHubReleaseAsset } from '@kuroko/contracts/githubRelease';

const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
export type GitHubRequest = (url: URL, init: RequestInit) => Promise<Response>;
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

async function readGitHubText(response: Response, limit: number, signal: AbortSignal) {
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) {
    await response.body?.cancel();
    throw new Error('GitHub response is unavailable or too large');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let text = '';
  try {
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.length;
      if (bytes > limit) throw new Error('GitHub response is too large');
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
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
  const response = await request(url, { redirect: 'manual', signal,
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' } });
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
