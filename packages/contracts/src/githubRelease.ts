export function readGitHubReleaseAsset(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) return;
  const url = URL.parse(value);
  if (!url || url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return;
  const match = /^\/([a-z\d-]+)\/([a-z\d_.-]+)\/releases\/download\/([^/]+)\/([^/]+)$/i.exec(url.pathname);
  if (!match) return;

  try {
    const owner = match[1]!.toLowerCase();
    const repo = match[2]!.toLowerCase();
    const tag = decodeURIComponent(match[3]!);
    const asset = decodeURIComponent(match[4]!);
    if (!/^[a-z\d_.+-]+$/i.test(tag) || tag === '.' || tag === '..' || !/^[a-z\d_.+ -]+\.json$/i.test(asset)) return;
    return { owner, repo, tag, asset,
      url: `https://github.com/${owner}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}` };
  } catch {
    return undefined;
  }
}
