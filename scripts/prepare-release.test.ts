import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function withRepository(run: (commit: (...args: string[]) => void, plan: () => string, output: string) => Promise<void>) {
  const cwd = mkdtempSync(join(tmpdir(), 'kuroko-release-plan-'));
  const output = join(cwd, 'plan');
  function command(...args: string[]) {
    const result = Bun.spawnSync(args, { cwd });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  try {
    command('git', 'init', '--quiet');
    command('git', 'config', 'user.name', 'Kuroko Tests');
    command('git', 'config', 'user.email', 'test@example.com');
    command('git', 'config', 'commit.gpgsign', 'false');
    await Bun.write(join(cwd, 'package.json'), '{\n  "version": "0.1.0"\n}\n');
    await Bun.write(join(cwd, 'CHANGELOG.md'), '# History\n\n## 0.1.0\n\n- First release\n');
    command('git', 'add', '--', 'package.json', 'CHANGELOG.md');
    command('git', 'commit', '--quiet', '-m', 'feat: first release');
    command('git', 'tag', 'v0.1.0');
    const commit = (...messages: string[]) => {
      command('git', 'commit', '--quiet', '--allow-empty', ...messages.flatMap((message) => ['-m', message]));
    };
    const plan = () => command(process.execPath, join(import.meta.dir, 'prepare-release.ts'), output);
    await run(commit, plan, output);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('plans from the current release tag and uses the largest version increment', async () => {
  await withRepository(async (commit, plan, output) => {
    commit('docs: update the guide');
    expect(plan()).toBe('');
    commit('fix: correct the download');
    expect(plan()).toBe('v0.1.1');
    commit('feat(settings): show release notes');
    expect(plan()).toBe('v0.2.0');
    expect((await Bun.file(join(output, 'package.json')).json()).version).toBe('0.2.0');
    const changelog = await Bun.file(join(output, 'CHANGELOG.md')).text();
    expect(changelog).toContain('## 0.2.0');
    expect(changelog).toContain('fix: correct the download');
    expect(changelog).toContain('feat(settings): show release notes');
    expect(changelog).toContain('## 0.1.0');
    expect(changelog).not.toContain('docs: update the guide');
    commit('refactor: change the API', 'BREAKING CHANGE: remove an endpoint');
    expect(plan()).toBe('v1.0.0');
  });
});
