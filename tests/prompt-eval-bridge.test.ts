import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildPromptEvalNotice, mapToPromptEvalSubcommand } from '../src/prompt-eval-bridge.js';

const CLI_PATH = resolve(import.meta.dirname, '../dist/cli.js');

describe('prompt-eval domain separation bridge', () => {
  it('maps extracted application LLM commands to their exact npx prompt-eval equivalents', () => {
    expect(mapToPromptEvalSubcommand('prompt-audit')).toBe('audit --diff');
    expect(mapToPromptEvalSubcommand('cost-optimize')).toBe('cost');
    expect(mapToPromptEvalSubcommand('latency-optimize')).toBe('latency');
    expect(mapToPromptEvalSubcommand('build-eval')).toBe('build-eval --write');
    expect(mapToPromptEvalSubcommand('hillclimb')).toBe('hillclimb');

    const plNotice = buildPromptEvalNotice('hillclimb', 'pl', './app');
    expect(plNotice.movedToPackage).toBe('@wondelai/prompt-eval');
    expect(plNotice.equivalentCommand).toBe('npx prompt-eval hillclimb ./app --lang pl');
    expect(plNotice.docsUrl).toBe('https://developertoolkit.ai/pl/prompt-eval/');
  });

  it('emits structured JSON migration guidance via compiled CLI without failing', () => {
    const run = spawnSync(process.execPath, [CLI_PATH, 'build-eval', '--format', 'json'], {
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    const parsed: unknown = JSON.parse(run.stdout);
    expect(parsed).toMatchObject({
      movedToPackage: '@wondelai/prompt-eval',
      unscopedPackage: 'prompt-eval',
      legacyCommand: 'build-eval',
      equivalentCommand: 'npx prompt-eval build-eval --write',
    });
  });
});
