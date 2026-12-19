import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'bun:test';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(ROOT, 'scripts', 'auto-version.mjs');

function computeNext(currentVersion: string, messages: ReadonlyArray<string>): string {
  return execFileSync(
    // Node, not process.execPath (Bun under `bun test`): the script ships and runs on Node.
    'node',
    [SCRIPT, '--compute', currentVersion, '--messages', JSON.stringify(messages)],
    { cwd: ROOT, encoding: 'utf8' },
  ).trim();
}

describe('scripts/auto-version.mjs semver calculation', () => {
  it('bumps patch for fix, chore, docs, and refactor commits', () => {
    expect(computeNext('0.2.1', ['fix(checks): tighten secret regex', 'chore: update lockfile'])).toBe('0.2.2');
  });

  it('bumps minor for feat commits and resets patch to 0', () => {
    expect(computeNext('0.2.1', ['fix: small tweak', 'feat(checks): detect opencode.json'])).toBe('0.3.0');
  });

  it('bumps minor for breaking changes while major is 0, and major once >= 1.0.0', () => {
    expect(computeNext('0.2.1', ['feat!: drop Node 18 support'])).toBe('0.3.0');
    expect(computeNext('1.4.2', ['refactor: rewrite output\n\nBREAKING CHANGE: new JSON schema'])).toBe('2.0.0');
  });

  it('returns the current version unchanged when commit list is empty', () => {
    expect(computeNext('0.2.1', [])).toBe('0.2.1');
  });
});
