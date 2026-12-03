import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

type Bump = 'major' | 'minor' | 'patch';
const rank: Record<Bump, number> = { major: 3, minor: 2, patch: 1 };
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const conventional = /^([a-z]+)(?:\([^)]+\))?(!)?: .+/;

function git(...args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { stderr: 'inherit' });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]} exited with ${result.exitCode}`);
  return result.stdout.toString();
}

function bumpFor(subject: string, body: string): Bump | undefined {
  const header = conventional.exec(subject);
  if (header?.[2] || /^BREAKING[ -]CHANGE: +\S/m.test(body)) return 'major';
  if (header?.[1] === 'feat') return 'minor';
  if (header?.[1] === 'fix' || header?.[1] === 'perf') return 'patch';
}

function increment(version: string, bump: Bump) {
  const [major, minor, patch] = version.split('.').map(BigInt) as [bigint, bigint, bigint];
  if (bump === 'major') return `${major + 1n}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1n}.0`;
  return `${major}.${minor}.${patch + 1n}`;
}

function releaseChanges(base: string) {
  const fields = git('log', '--no-merges', '-z', '--format=%H%x00%s%x00%b', `${base}..HEAD`, '--').split('\0');
  const notes: string[] = [];
  let bump: Bump | undefined;
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [sha, subject, body] = fields.slice(i, i + 3) as [string, string, string];
    const change = bumpFor(subject, body);
    if (!change) continue;
    if (!bump || rank[change] > rank[bump]) bump = change;
    const escaped = subject.replace(/[\\`*_\[\]<>]/g, '\\$&');
    notes.push(`- ${escaped} (\`${sha.slice(0, 7)}\`)`);
  }
  return { bump, notes };
}

async function prepareRelease(directory: string) {
  const manifest = await Bun.file('package.json').text();
  const { version } = JSON.parse(manifest) as { version?: unknown };
  if (typeof version !== 'string' || !stableVersion.test(version)) throw new Error('Expected a stable app version in package.json');
  const baseTag = `v${version}`;
  const base = git('tag', '--merged', 'HEAD', '--list', baseTag).trim();
  if (!base) {
    console.error(`No matching version tag ${baseTag} in the history. Use the tagged release workflow for that version.`);
    return;
  }

  const { bump, notes } = releaseChanges(`refs/tags/${base}`);
  if (!bump) return;

  const next = increment(version, bump);
  const nextManifest = manifest.replace(/^(\s*"version"\s*:\s*)"[^"\r\n]+"/m, `$1"${next}"`);
  if (JSON.parse(nextManifest).version !== next) throw new Error('Could not update the manifest version');
  const changelog = (await Bun.file('CHANGELOG.md').text()).replaceAll('\r\n', '\n');
  const firstSection = changelog.indexOf('\n## ');
  if (firstSection < 0) throw new Error('Expected version sections in CHANGELOG.md');
  const entry = `## ${next}\n\n${notes.join('\n')}\n\n`;

  await mkdir(directory, { recursive: true });
  await Bun.write(join(directory, 'package.json'), nextManifest);
  await Bun.write(join(directory, 'CHANGELOG.md'), changelog.slice(0, firstSection + 1) + entry + changelog.slice(firstSection + 1));
  console.log(`v${next}`);
}

const directory = process.argv[2];
if (!directory) throw new Error('Pass an output directory for the prepared release');
await prepareRelease(directory);
