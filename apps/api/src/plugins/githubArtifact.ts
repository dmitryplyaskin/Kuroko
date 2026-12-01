const publicAsset = /^\/[a-z\d-]+\/[a-z\d_.-]+\/releases\/download\/[a-z\d_.%+-]+\/[a-z\d_.%+-]+\.json$/i;
const assetHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);

function secureUrl(url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password && !url.hash;
}

function releaseUrl(url: URL) {
  return secureUrl(url) && url.hostname === 'github.com' && !url.search && !/%(?:2f|5c)/i.test(url.pathname) && publicAsset.test(url.pathname);
}

export async function readGitHubPluginArtifact(source: string, limit: number, request: (url: URL, init: RequestInit) => Promise<Response> = fetch) {
  let url = URL.parse(source);
  if (!url || !releaseUrl(url)) throw new Error('Use an HTTPS GitHub Release URL for a JSON asset pinned to a tag');
  const signal = AbortSignal.timeout(30_000);
  for (let redirect = 0; redirect <= 3; redirect++) {
    let response: Response;
    try { response = await request(url, { redirect: 'manual', signal }); }
    catch { throw new Error('GitHub asset request failed'); }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('Location');
      await response.body?.cancel();
      const target: URL | null = location ? URL.parse(location, url.href) : null;
      if (!target || !(releaseUrl(target) || (secureUrl(target) && assetHosts.has(target.hostname)))) throw new Error('Unexpected GitHub asset redirect');
      url = target;
      continue;
    }
    if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit) {
      await response.body?.cancel();
      throw new Error('GitHub asset is unavailable or too large');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let bytes = 0;
    let text = '';
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) return text + decoder.decode();
        bytes += chunk.value.length;
        if (bytes > limit) throw new Error('GitHub asset is too large');
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  throw new Error('Too many GitHub asset redirects');
}
