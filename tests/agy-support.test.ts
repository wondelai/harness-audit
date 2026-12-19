import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { auditRepo, initHarness, normalizeToolName } from '../src/index.js';
import { createTempRepo } from './fixtures.js';
import type { TempRepo } from './fixtures.js';

const repos: Array<TempRepo> = [];
const track = (r: TempRepo): TempRepo => {
  repos.push(r);
  return r;
};

afterEach(() => {
  while (repos.length > 0) {
    repos.pop()!.cleanup();
  }
});

describe('Google Antigravity (agy) and OpenCode harness support', () => {
  it('detects agy and opencode, validates GEMINI.md 24 KiB cap, and recognizes thin GEMINI.md pointers', () => {
    const clean = track(createTempRepo('ha-agy-clean-'));
    clean.write('package.json', JSON.stringify({ name: 'agy-app', scripts: { test: 'vitest run', lint: 'oxlint' } }));
    clean.write('AGENTS.md', '# agy-app\n\nRun `npm test` and `npm run lint`.\nNever deploy to production locally.\nUse `workspace: "share"` for parallel writers.\n');
    clean.write('GEMINI.md', 'Follow AGENTS.md.\nKeep rules under 24 KiB.\n');
    clean.write('.agents/rules/testing.md', '# Testing\nPin behavioral expectations.\n');
    clean.write('.agents/mcp_config.json', JSON.stringify({ mcpServers: { docs: { url: 'https://docs.example.com/mcp' } } }));
    clean.write('opencode.json', JSON.stringify({ instructions: ['AGENTS.md'] }));

    const report = auditRepo(clean.dir);
    expect(report.stack.detectedTools).toContain('agy');
    expect(report.stack.detectedTools).toContain('opencode');
    const byId = new Map(report.checks.map((c) => [c.id, c]));
    expect(byId.get('intent.instructions-file')?.status).toBe('pass');
    expect(byId.get('intent.single-source')?.status).toBe('pass');
    expect(byId.get('intent.instruction-budget')?.status).toBe('pass');
    expect(byId.get('intent.scoped-rules')?.status).toBe('pass');
    expect(byId.get('harness.mcp-hygiene')?.status).toBe('pass');
    expect(byId.get('graph.worktree-isolation')?.evidence.join(' ')).toContain('workspace: "share"');

    // Oversized GEMINI.md (> 24 KiB) fails budget check
    const huge = track(createTempRepo('ha-agy-huge-'));
    huge.write('GEMINI.md', `# Rules\n${'x'.repeat(26 * 1024)}\n`);
    const hugeReport = auditRepo(huge.dir);
    const budget = hugeReport.checks.find((c) => c.id === 'intent.instruction-budget')!;
    expect(budget.status).toBe('fail');
    expect(budget.evidence.join(' ')).toContain('24 KiB');
  });

  it('validates Antigravity .agents/hooks.json schema, fail-open PreToolUse trap, and Stop continuationActive guard', () => {
    const bad = track(createTempRepo('ha-agy-hooks-bad-'));
    bad.write(
      '.agents/hooks.json',
      JSON.stringify(
        {
          'broken-pre': {
            PreToolUse: [{ type: 'command', command: 'echo oops' }],
          },
          'fail-open-guard': {
            PreToolUse: [
              {
                matcher: 'run_command',
                hooks: [{ type: 'command', command: 'echo wrangler deploy && exit 2' }],
              },
            ],
          },
          'looping-stop': {
            Stop: [{ type: 'command', command: 'npm test' }],
          },
          'claude-copy-paste': {
            PreInvocation: [{ type: 'command', command: 'echo \'{"additionalContext":"hi"}\'' }],
          },
          'disabled-hook': {
            enabled: false,
            Stop: [{ type: 'command', command: 'echo disabled' }],
          },
        },
        null,
        2,
      ),
    );
    bad.write('.agents/mcp_config.json', JSON.stringify({ mcpServers: { legacy: { url: 'https://api.example.com/sse' } } }));

    const badReport = auditRepo(bad.dir);
    const hooksCheck = badReport.checks.find((c) => c.id === 'harness.hooks')!;
    const mcpCheck = badReport.checks.find((c) => c.id === 'harness.mcp-hygiene')!;

    expect(hooksCheck.status).toBe('fail');
    const ev = hooksCheck.evidence.join('\n');
    expect(ev).toContain('requires grouped { matcher, hooks');
    expect(ev).toContain('fail open on non-zero exit');
    expect(ev).toContain('continuationActive');
    expect(ev).toContain('additionalContext');
    expect(ev).toContain('disabled hooks: disabled-hook');

    expect(mcpCheck.status).toBe('fail');
    expect(mcpCheck.evidence.join(' ')).toContain('Antigravity does not support');
  });

  it('scaffolds valid Antigravity files via init --tools antigravity that pass harness.hooks on re-audit', () => {
    expect(normalizeToolName('antigravity')).toBe('agy');
    expect(normalizeToolName('agy')).toBe('agy');
    expect(normalizeToolName('opencode')).toBe('opencode');

    const repo = track(createTempRepo('ha-agy-init-'));
    repo.write('package.json', JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"', lint: 'node -e "process.exit(0)"' } }));
    repo.write('package-lock.json', '{ "lockfileVersion": 3 }\n');

    const res = initHarness(repo.dir, { tools: ['agy'] });
    expect(res.tools).toEqual(['agy']);
    expect(existsSync(join(repo.dir, 'GEMINI.md'))).toBe(true);
    expect(existsSync(join(repo.dir, '.agents/hooks.json'))).toBe(true);
    expect(existsSync(join(repo.dir, '.agents/skills/harness-optimize/SKILL.md'))).toBe(true);
    const hooksRaw = readFileSync(join(repo.dir, '.agents/hooks.json'), 'utf8');
    expect(hooksRaw).toContain('continuationActive');

    // Execute generated Stop hook command to prove shell quoting is valid
    const parsedHooks: unknown = JSON.parse(hooksRaw);
    const verifyStop =
      typeof parsedHooks === 'object' && parsedHooks !== null && 'verify-stop' in parsedHooks
        ? parsedHooks['verify-stop']
        : null;
    const stopList =
      typeof verifyStop === 'object' && verifyStop !== null && 'Stop' in verifyStop && Array.isArray(verifyStop.Stop)
        ? verifyStop.Stop
        : [];
    const firstStop: unknown = stopList[0];
    const stopCmd =
      typeof firstStop === 'object' && firstStop !== null && 'command' in firstStop && typeof firstStop.command === 'string'
        ? firstStop.command
        : '';
    expect(stopCmd.length).toBeGreaterThan(0);
    const execResult = spawnSync(stopCmd, {
      cwd: repo.dir,
      shell: true,
      input: JSON.stringify({ continuationActive: true }),
      encoding: 'utf8',
    });
    expect(execResult.status).toBe(0);
    expect(JSON.parse(execResult.stdout.trim())).toEqual({ decision: 'allow' });

    const reAudit = auditRepo(repo.dir);
    const hooks = reAudit.checks.find((c) => c.id === 'harness.hooks')!;
    expect(hooks.status).toBe('pass');
    expect(hooks.evidence.join(' ')).toContain('continuationActive');
  });
});
