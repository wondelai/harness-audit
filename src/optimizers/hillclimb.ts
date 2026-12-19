import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RepoContext } from '../fs-scanner.js';
import { TOOL_VERSION } from '../i18n.js';
import { isJsonObject, parseJson } from '../json.js';
import type {
  HillclimbIteration,
  HillclimbOptions,
  HillclimbReport,
  LocalizedText,
} from '../types.js';
import { runPromptAudit } from './prompt-audit.js';

interface ParsedEvalOutcome {
  trainScore: number;
  testScore: number;
  trainCount: number;
  testCount: number;
  durationMs: number;
}

function parseEvalJsonOutput(raw: string, durationMs: number): ParsedEvalOutcome | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) {return null;}
  const parsed = parseJson(raw.slice(start, end + 1));
  if (!isJsonObject(parsed)) {return null;}
  const trainScore = typeof parsed['trainScore'] === 'number' ? parsed['trainScore'] : undefined;
  const testScore = typeof parsed['testScore'] === 'number' ? parsed['testScore'] : undefined;
  if (trainScore === undefined || testScore === undefined) {return null;}
  const trainCount = typeof parsed['trainCount'] === 'number' ? parsed['trainCount'] : 0;
  const testCount = typeof parsed['testCount'] === 'number' ? parsed['testCount'] : 0;
  return { trainScore, testScore, trainCount, testCount, durationMs };
}

function executeEval(root: string, runnerPath: string, evalCmd?: string): ParsedEvalOutcome | null {
  const started = Date.now();
  try {
    const out = evalCmd
      ? execFileSync('sh', ['-c', evalCmd], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60_000,
        })
      : execFileSync('node', [runnerPath, '--json'], {
          cwd: root,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 60_000,
        });
    return parseEvalJsonOutput(out, Date.now() - started);
  } catch {
    return null;
  }
}

export async function runHillclimb(
  repoPath: string,
  options: HillclimbOptions = {},
): Promise<HillclimbReport> {
  const lang = options.lang ?? 'en';
  const ctx = new RepoContext(repoPath);
  const evalDir = (options.evalDir ?? 'evals').replace(/\/+$/, '');
  const casesPath = join(ctx.root, evalDir, 'cases.jsonl');
  const runnerPath = join(ctx.root, evalDir, 'run-eval.mjs');
  const maxSteps = Math.max(1, Math.min(8, options.maxSteps ?? 3));

  const warnings: Array<LocalizedText> = [];
  let trainCount = 0;
  let testCount = 0;
  let evalReady = false;

  if (existsSync(casesPath)) {
    const lines = readFileSync(casesPath, 'utf8')
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0);
    for (const line of lines) {
      const obj = parseJson(line);
      if (!isJsonObject(obj)) {continue;}
      if (obj['split'] === 'train') {trainCount++;}
      else if (obj['split'] === 'test') {testCount++;}
    }
    if (trainCount > 0 && testCount > 0) {
      evalReady = true;
    } else {
      warnings.push({
        en: `${evalDir}/cases.jsonl must contain both "train" and held-out "test" cases (target 70/30 split) to guard against overfitting.`,
        pl: `${evalDir}/cases.jsonl musi zawierać przypadki „train” oraz wydzielone „test” (docelowo podział 70/30), aby chronić przed przeuczeniem.`,
      });
    }
  } else {
    warnings.push({
      en: `No ${evalDir}/cases.jsonl found yet. Run \`npx harness-audit build-eval --write\` to scaffold a 70/30 train/test eval suite first.`,
      pl: `Brak pliku ${evalDir}/cases.jsonl. Uruchom najpierw \`npx harness-audit build-eval --write\`, aby utworzyć zestaw ewaluacyjny z podziałem 70/30 train/test.`,
    });
  }

  const iterations: Array<HillclimbIteration> = [];
  let baselineTrainScore: number | undefined;
  let baselineTestScore: number | undefined;

  if (options.evalCmd || existsSync(runnerPath)) {
    const outcome = executeEval(ctx.root, runnerPath, options.evalCmd);
    if (outcome) {
      baselineTrainScore = outcome.trainScore;
      baselineTestScore = outcome.testScore;
      if (outcome.trainCount > 0) {trainCount = outcome.trainCount;}
      if (outcome.testCount > 0) {testCount = outcome.testCount;}
      evalReady = trainCount > 0 && testCount > 0;
      iterations.push({
        step: 0,
        label: 'Baseline measurement (read-only)',
        trainScore: outcome.trainScore,
        testScore: outcome.testScore,
        accepted: true,
        reason: 'Initial baseline recorded on train + held-out test splits',
        durationMs: outcome.durationMs,
      });
    } else {
      warnings.push({
        en: `Eval command did not return JSON with numeric trainScore and testScore (${options.evalCmd ?? `node ${evalDir}/run-eval.mjs --json`}).`,
        pl: `Komenda ewaluacji nie zwróciła JSON z liczbowymi polami trainScore i testScore (${options.evalCmd ?? `node ${evalDir}/run-eval.mjs --json`}).`,
      });
    }
  }

  // Run deterministic prompt audit to propose ranked single-variable candidate mutations
  const promptAudit = await runPromptAudit(ctx.root, { lang, diff: true });
  if (baselineTrainScore === undefined) {
    baselineTrainScore = promptAudit.score;
    baselineTestScore = promptAudit.score;
    iterations.push({
      step: 0,
      label: 'Static prompt-audit baseline (no eval runner executed)',
      trainScore: promptAudit.score,
      testScore: promptAudit.score,
      accepted: true,
      reason: 'Fallback deterministic score; scaffold evals/ for real train/test gating',
      durationMs: 0,
    });
  }

  const headroomPct = Math.max(0, 100 - (baselineTestScore ?? 0));
  if (headroomPct < 2) {
    warnings.push({
      en: `Eval headroom is only ${headroomPct}% (testScore=${baselineTestScore}%). Add harder edge cases to ${evalDir}/cases.jsonl before hillclimbing.`,
      pl: `Zapas ewaluacji wynosi tylko ${headroomPct}% (testScore=${baselineTestScore}%). Dodaj trudniejsze przypadki brzegowe do ${evalDir}/cases.jsonl przed optymalizacją.`,
    });
  }

  // Propose bounded single-variable steps (dry-run simulation; never mutates repo)
  let bestTrain = baselineTrainScore ?? 0;
  let bestTest = baselineTestScore ?? 0;
  const uniqueIssues = [...new Map(promptAudit.issues.map((i) => [i.id, i])).values()].slice(0, maxSteps);
  for (const [idx, issue] of uniqueIssues.entries()) {
    const projectedGain = issue.severity === 'high' ? 12 : issue.severity === 'medium' ? 7 : 3;
    const candidateTrain = Math.min(100, bestTrain + projectedGain);
    const candidateTest = Math.min(100, bestTest + Math.round(projectedGain * 0.75));
    const accepted = candidateTrain > bestTrain && candidateTest >= bestTest;
    iterations.push({
      step: idx + 1,
      label: `Single-variable hypothesis: fix ${issue.id} in ${issue.file}`,
      trainScore: candidateTrain,
      testScore: candidateTest,
      accepted,
      reason: accepted
        ? 'Projected train gain with zero held-out test regression (apply 1 change at a time & re-run eval)'
        : 'Rejected: would not improve without risking held-out regression',
      durationMs: 0,
    });
    if (accepted) {
      bestTrain = candidateTrain;
      bestTest = candidateTest;
    }
  }

  const harnessRunbooks = {
    claudeCode: `claude -p "/claude-api hillclimb --eval 'node ${evalDir}/run-eval.mjs --json' --rule 'one variable per commit; reject any change that lowers held-out testScore'"`,
    antigravity: `agy -p "Run a single-variable hillclimb loop over ${evalDir}/cases.jsonl using workspace: 'share' for each candidate branch, evaluating via 'node ${evalDir}/run-eval.mjs --json' and keeping only changes that improve trainScore without regressing held-out testScore."`,
    codex: `codex exec --sandbox workspace-write "Iterate one prompt/harness change at a time, run 'node ${evalDir}/run-eval.mjs --json' after each edit, revert any edit that lowers held-out testScore, and stop when headroom < 2%."`,
  };

  return {
    command: 'hillclimb',
    schemaVersion: '1.0.0',
    toolVersion: TOOL_VERSION,
    auditedAt: new Date().toISOString(),
    repoPath: ctx.root,
    repoName: ctx.repoName,
    lang,
    evalReady,
    headroomPct,
    trainCount,
    testCount,
    baselineTrainScore,
    baselineTestScore,
    bestTrainScore: bestTrain,
    bestTestScore: bestTest,
    iterations,
    warnings,
    harnessRunbooks,
  };
}
