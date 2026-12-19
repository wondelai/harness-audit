import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  renderOptimizerReport,
  runBuildEval,
  runCostOptimize,
  runHillclimb,
  runLatencyOptimize,
  runPromptAudit,
} from '../src/index.js';
import { createTempRepo, parseJsonAs } from './fixtures.js';
import type { TempRepo } from './fixtures.js';

const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const CLI_PATH = join(PACKAGE_ROOT, 'dist', 'cli.js');

const repos: Array<TempRepo> = [];
const track = (r: TempRepo): TempRepo => {
  repos.push(r);
  return r;
};

beforeAll(() => {
  if (!existsSync(CLI_PATH)) {
    execFileSync('npm', ['run', 'build'], { cwd: PACKAGE_ROOT, stdio: 'pipe' });
  }
});

afterEach(() => {
  while (repos.length > 0) {
    repos.pop()!.cleanup();
  }
});

describe('cross-harness optimization subcommands (prompt-audit, cost-optimize, latency-optimize, build-eval, hillclimb)', () => {
  it('prompt-audit flags CoT overrides, filler, raw JSON begging, cache-busting prefixes, and emits read-only unified diffs', async () => {
    const repo = track(createTempRepo('ha-prompt-opt-'));
    const originalAgents = [
      '# Demo',
      'Timestamp: {{timestamp}}',
      'Think step-by-step inside <scratchpad> before answering.',
      'Always write clean code and follow best practices.',
      'Return valid JSON only and do not wrap in markdown fences.',
      'NEVER EVER break prod. CRITICAL MUST ALWAYS verify. STRICTLY FORBIDDEN ALWAYS fail.',
    ].join('\n');
    repo.write('AGENTS.md', originalAgents);
    repo.write('.agents/skills/tiny/SKILL.md', '---\nname: tiny\ndescription: short\n---\n# Tiny\n');
    repo.write(
      'src/prompt.ts',
      'export function makePrompt(userInput: string) {\n  const systemPrompt = `Now: ${Date.now()} ${userInput}`;\n  return systemPrompt;\n}\n',
    );

    const report = await runPromptAudit(repo.dir, { diff: true, lang: 'en' });
    const ids = report.issues.map((i) => i.id);
    expect(ids).toContain('prompt.legacy-cot');
    expect(ids).toContain('prompt.aspirational-filler');
    expect(ids).toContain('prompt.raw-json-begging');
    expect(ids).toContain('prompt.cache-busting-prefix');
    expect(ids).toContain('prompt.vague-skill-description');
    expect(ids).toContain('prompt.untrusted-interpolation');
    expect(report.diffs.length).toBeGreaterThan(0);
    expect(report.diffs[0]?.unified).toContain('--- a/AGENTS.md');
    // Strictly read-only
    expect(readFileSync(join(repo.dir, 'AGENTS.md'), 'utf8')).toBe(originalAgents);

    // Renders in all 4 formats without throwing
    for (const fmt of ['terminal', 'md', 'html', 'json'] as const) {
      const rendered = renderOptimizerReport(report, fmt, 'pl');
      expect(rendered.length).toBeGreaterThan(50);
    }
  });

  it('cost-optimize and latency-optimize detect always-on bloat, LLM SDKs, cold-start MCP launchers, heavy hooks, and sequential awaits', () => {
    const repo = track(createTempRepo('ha-cost-lat-'));
    repo.write(
      'package.json',
      JSON.stringify({
        name: 'llm-svc',
        dependencies: { '@anthropic-ai/sdk': '^0.50.0', '@google/genai': '^1.0.0' },
      }),
    );
    repo.write('AGENTS.md', `# Rules\n${'Detailed rule line for always-on token measurement.\n'.repeat(180)}`);
    repo.write(
      '.agents/mcp_config.json',
      JSON.stringify({
        mcpServers: {
          docs: { command: 'npx', args: ['-y', '@example/docs-mcp'] },
        },
      }),
    );
    repo.write(
      '.claude/settings.json',
      JSON.stringify({
        hooks: {
          Stop: [{ hooks: [{ type: 'command', command: 'npx playwright test' }] }],
        },
      }),
    );
    repo.write(
      'src/batch.ts',
      `export async function run(client: { messages: { create: (x: unknown) => Promise<unknown> } }, items: Array<string>) {
  const out = [];
  for (const item of items) {
    out.push(await client.messages.create({ model: 'claude-opus-5-5', messages: [{ role: 'user', content: item }] }));
  }
  return out;
}\n`,
    );

    const cost = runCostOptimize(repo.dir, 'en');
    expect(cost.detectedSdkProviders).toContain('Anthropic SDK');
    expect(cost.detectedSdkProviders).toContain('Google GenAI SDK');
    expect(cost.alwaysOnTokensEst).toBeGreaterThan(1500);
    expect(cost.levers).toHaveLength(5);

    const lat = runLatencyOptimize(repo.dir, 'pl');
    expect(lat.coldStartMcpServers.length).toBeGreaterThan(0);
    expect(lat.stopHookCommands.length).toBeGreaterThan(0);
    expect(lat.sequentialAwaitFiles).toContain('src/batch.ts');
    expect(lat.levers).toHaveLength(4);
  });

  it('build-eval scaffolds a runnable 70/30 train/test eval suite and hillclimb executes it end to end via CLI', async () => {
    const repo = track(createTempRepo('ha-eval-hc-'));
    repo.write('package.json', JSON.stringify({ name: 'eval-demo', scripts: { test: 'node -e "process.exit(0)"' } }));
    repo.write('AGENTS.md', '# eval-demo\n\nThink step-by-step.\nAlways write clean code.\n');

    // Dry-run writes nothing
    const preview = runBuildEval(repo.dir, { write: false });
    expect(preview.dryRun).toBe(true);
    expect(preview.trainCount).toBe(7);
    expect(preview.testCount).toBe(3);
    expect(existsSync(join(repo.dir, 'evals/cases.jsonl'))).toBe(false);

    // Real write creates runnable suite
    const written = runBuildEval(repo.dir, { write: true });
    expect(written.written).toBe(true);
    expect(existsSync(join(repo.dir, 'evals/cases.jsonl'))).toBe(true);
    expect(existsSync(join(repo.dir, 'evals/run-eval.mjs'))).toBe(true);

    // Execute generated run-eval.mjs directly
    const evalExec = spawnSync('node', ['evals/run-eval.mjs', '--json'], {
      cwd: repo.dir,
      encoding: 'utf8',
    });
    expect(evalExec.status).toBe(0);
    const evalJson = parseJsonAs<{ trainScore: number; testScore: number; trainCount: number; testCount: number }>(evalExec.stdout);
    expect(evalJson.trainCount).toBe(7);
    expect(evalJson.testCount).toBe(3);
    expect(evalJson.trainScore).toBeLessThan(100);

    // Run hillclimb programmatically and via compiled CLI
    const hc = await runHillclimb(repo.dir, { lang: 'en' });
    expect(hc.evalReady).toBe(true);
    expect(hc.trainCount).toBe(7);
    expect(hc.testCount).toBe(3);
    expect(hc.harnessRunbooks.claudeCode).toContain('/claude-api hillclimb');
    expect(hc.harnessRunbooks.antigravity).toContain('agy -p');
    expect(hc.harnessRunbooks.codex).toContain('codex exec');

    const cliRun = spawnSync('node', [CLI_PATH, 'hillclimb', repo.dir, '--format', 'json'], {
      encoding: 'utf8',
    });
    expect(cliRun.status).toBe(0);
    const cliParsed = parseJsonAs<{ command: string; evalReady: boolean; iterations: Array<{ step: number }> }>(cliRun.stdout);
    expect(cliParsed.command).toBe('hillclimb');
    expect(cliParsed.evalReady).toBe(true);
    expect(cliParsed.iterations.length).toBeGreaterThanOrEqual(2);
  });
});
