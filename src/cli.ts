import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { runDeepReview } from './deep.js';
import { RepoContext } from './fs-scanner.js';
import { TOOL_VERSION, UI } from './i18n.js';
import { auditRepo } from './index.js';
import { initHarness, normalizeToolName } from './init.js';
import { runInteractiveInterview } from './interview.js';
import {
  renderOptimizerReport,
  runBuildEval,
  runCostOptimize,
  runHillclimb,
  runLatencyOptimize,
  runPromptAudit,
} from './optimizers/index.js';
import { generateFixPrompt } from './prompt-gen.js';
import { renderReport } from './renderers/index.js';
import type {
  CliCommand,
  DeepProvider,
  InterviewRole,
  Lang,
  OutputFormat,
  SupportedTool,
} from './types.js';

interface ParsedArgs {
  command: CliCommand;
  targetPath: string;
  format: OutputFormat;
  out?: string;
  lang: Lang;
  ci: boolean;
  minScore?: number;
  noPromo: boolean;
  interview: boolean;
  role: InterviewRole;
  deep: boolean;
  provider: DeepProvider;
  prompt: boolean;
  diff: boolean;
  write: boolean;
  evalCmd?: string;
  evalDir?: string;
  maxSteps?: number;
  dryRun: boolean;
  force: boolean;
  verbose: boolean;
  tools?: Array<SupportedTool>;
  help: boolean;
  version: boolean;
}

const VALID_PROVIDERS: ReadonlySet<string> = new Set([
  'auto',
  'anthropic',
  'openai',
  'gemini',
  'claude',
  'codex',
  'agy',
]);

function isDeepProvider(val: string | undefined): val is DeepProvider {
  return typeof val === 'string' && VALID_PROVIDERS.has(val);
}

function parseArgs(argv: Array<string>): ParsedArgs {
  const args: ParsedArgs = {
    command: 'audit',
    targetPath: '.',
    format: 'terminal',
    lang: 'en',
    ci: false,
    noPromo: false,
    interview: false,
    role: 'dev',
    deep: false,
    provider: 'auto',
    prompt: false,
    diff: true,
    write: false,
    dryRun: false,
    force: false,
    verbose: false,
    help: false,
    version: false,
  };

  const positional: Array<string> = [];

  for (let i = 0; i < argv.length; i++) {
    const token = (argv[i] ?? '');
    if (token === '--help' || token === '-h') {
      args.help = true;
    } else if (token === '--version' || token === '-v') {
      args.version = true;
    } else if (token === '--ci') {
      args.ci = true;
    } else if (token === '--no-promo') {
      args.noPromo = true;
    } else if (token === '--interview') {
      args.interview = true;
    } else if (token === '--deep') {
      args.deep = true;
    } else if (token === '--prompt') {
      args.prompt = true;
    } else if (token === '--diff') {
      args.diff = true;
    } else if (token === '--no-diff') {
      args.diff = false;
    } else if (token === '--write') {
      args.write = true;
    } else if (token === '--dry-run') {
      args.dryRun = true;
    } else if (token === '--force') {
      args.force = true;
    } else if (token === '--verbose') {
      args.verbose = true;
    } else if (token === '--format' || token.startsWith('--format=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      if (val === 'terminal' || val === 'md' || val === 'html' || val === 'json') {
        args.format = val;
      } else {
        throw new Error(`Invalid --format value: ${val}. Expected terminal | md | html | json.`);
      }
    } else if (token === '--out' || token.startsWith('--out=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      if (!val) {throw new Error('Missing value for --out');}
      args.out = val;
    } else if (token === '--lang' || token.startsWith('--lang=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      if (val === 'en' || val === 'pl') {
        args.lang = val;
      } else {
        throw new Error(`Invalid --lang value: ${val}. Expected en | pl.`);
      }
    } else if (token === '--provider' || token.startsWith('--provider=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      const normalized = val === 'antigravity' ? 'agy' : val;
      if (isDeepProvider(normalized)) {
        args.provider = normalized;
      } else {
        throw new Error(`Invalid --provider value: ${val}. Expected auto | anthropic | openai | gemini | claude | codex | agy.`);
      }
    } else if (token === '--eval-cmd' || token.startsWith('--eval-cmd=')) {
      const val = token.includes('=') ? token.slice(token.indexOf('=') + 1) : argv[++i];
      if (!val) {throw new Error('Missing value for --eval-cmd');}
      args.evalCmd = val;
    } else if (token === '--eval-dir' || token.startsWith('--eval-dir=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      if (!val) {throw new Error('Missing value for --eval-dir');}
      args.evalDir = val;
    } else if (token === '--max-steps' || token.startsWith('--max-steps=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      const num = Number(val);
      if (!Number.isInteger(num) || num < 1 || num > 20) {
        throw new Error(`Invalid --max-steps value: ${val}. Expected integer 1–20.`);
      }
      args.maxSteps = num;
    } else if (token === '--min-score' || token.startsWith('--min-score=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0 || num > 100) {
        throw new Error(`Invalid --min-score value: ${val}. Expected number 0–100.`);
      }
      args.minScore = num;
    } else if (token === '--role' || token.startsWith('--role=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      if (val === 'dev' || val === 'lead' || val === 'cto') {
        args.role = val;
      } else {
        throw new Error(`Invalid --role value: ${val}. Expected dev | lead | cto.`);
      }
    } else if (token === '--tools' || token.startsWith('--tools=')) {
      const val = token.includes('=') ? token.split('=')[1] : argv[++i];
      if (!val) {throw new Error('Missing value for --tools');}
      const list = val.split(',').map((s) => s.trim()).filter(Boolean);
      const valid: Array<SupportedTool> = [];
      for (const item of list) {
        const normalized = normalizeToolName(item);
        if (normalized) {
          if (!valid.includes(normalized)) {valid.push(normalized);}
        } else {
          throw new Error(`Invalid tool in --tools: ${item}. Expected claude-code, cursor, codex, agy (antigravity), opencode.`);
        }
      }
      args.tools = valid;
    } else if (token.startsWith('-')) {
      throw new Error(`Unknown flag: ${token}`);
    } else {
      positional.push(token);
    }
  }

  const first = positional[0];
  if (
    first === 'init' ||
    first === 'prompt-audit' ||
    first === 'cost-optimize' ||
    first === 'latency-optimize' ||
    first === 'build-eval' ||
    first === 'hillclimb'
  ) {
    args.command = first;
    args.targetPath = positional[1] ?? '.';
  } else if (first === 'harness-audit') {
    args.command = 'audit';
    args.targetPath = positional[1] ?? '.';
  } else if (first) {
    args.targetPath = first;
  }

  return args;
}

function emitOutput(output: string, out: string | undefined, ci: boolean): void {
  if (out) {
    const outPath = resolve(out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, output, 'utf8');
    if (!ci) {
      process.stderr.write(`Wrote report to ${outPath}\n`);
    }
  } else {
    process.stdout.write(output);
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.version) {
    process.stdout.write(`${TOOL_VERSION}\n`);
    return;
  }
  if (args.help) {
    process.stdout.write(UI.cliHelp[args.lang]);
    return;
  }

  if (args.command === 'init') {
    const result = initHarness(args.targetPath, {
      dryRun: args.dryRun,
      force: args.force,
      tools: args.tools,
      lang: args.lang,
    });

    const header = result.dryRun
      ? `[dry-run] Planned harness scaffold for ${result.repoPath} (tools: ${result.tools.join(', ')})`
      : `Scaffolded harness files in ${result.repoPath} (tools: ${result.tools.join(', ')})`;
    process.stdout.write(`${header}\n`);
    for (const a of result.actions) {
      const sym = a.action === 'skip' ? 'SKIP' : a.action === 'overwrite' ? 'OVERWRITE' : 'CREATE';
      process.stdout.write(`  [${sym}] ${a.path} — ${a.reason}\n`);
      // A dry run is a preview: show what would land on disk, not just where.
      if (result.dryRun && a.action !== 'skip') {
        for (const line of a.content.replace(/\n$/, '').split('\n')) {
          process.stdout.write(`      | ${line}\n`);
        }
      }
    }
    if (result.dryRun && result.actions.some((a) => a.action !== 'skip')) {
      process.stdout.write('\nNothing was written. Run again without --dry-run to create these files.\n');
    }
    return;
  }

  if (args.command === 'prompt-audit') {
    const report = await runPromptAudit(args.targetPath, {
      lang: args.lang,
      diff: args.diff,
      deep: args.deep,
      provider: args.provider,
    });
    emitOutput(renderOptimizerReport(report, args.format, args.lang), args.out, args.ci);
    if (args.minScore !== undefined && report.score < args.minScore) {process.exitCode = 1;}
    return;
  }

  if (args.command === 'cost-optimize') {
    const report = runCostOptimize(args.targetPath, args.lang);
    emitOutput(renderOptimizerReport(report, args.format, args.lang), args.out, args.ci);
    if (args.minScore !== undefined && report.score < args.minScore) {process.exitCode = 1;}
    return;
  }

  if (args.command === 'latency-optimize') {
    const report = runLatencyOptimize(args.targetPath, args.lang);
    emitOutput(renderOptimizerReport(report, args.format, args.lang), args.out, args.ci);
    if (args.minScore !== undefined && report.score < args.minScore) {process.exitCode = 1;}
    return;
  }

  if (args.command === 'build-eval') {
    const report = runBuildEval(args.targetPath, {
      lang: args.lang,
      write: args.write && !args.dryRun,
      force: args.force,
      outDir: args.evalDir,
    });
    emitOutput(renderOptimizerReport(report, args.format, args.lang), args.out, args.ci);
    return;
  }

  if (args.command === 'hillclimb') {
    const report = await runHillclimb(args.targetPath, {
      lang: args.lang,
      evalDir: args.evalDir,
      evalCmd: args.evalCmd,
      maxSteps: args.maxSteps,
    });
    emitOutput(renderOptimizerReport(report, args.format, args.lang), args.out, args.ci);
    return;
  }

  // Default: audit command
  const interviewResult = args.interview
    ? await runInteractiveInterview(args.role, args.lang)
    : undefined;

  let report = auditRepo(args.targetPath, {
    lang: args.lang,
    role: args.role,
    interview: interviewResult,
  });

  if (args.deep) {
    const ctx = new RepoContext(args.targetPath);
    const deepResult = await runDeepReview(ctx, report.checks, args.lang, process.env, args.provider);
    report = { ...report, deepReview: deepResult };
  }

  const output = args.prompt
    ? generateFixPrompt(report, args.lang)
    : renderReport(report, args.format, {
        lang: args.lang,
        ci: args.ci,
        noPromo: args.noPromo,
        verbose: args.verbose,
      });

  emitOutput(output, args.out, args.ci);

  if (args.minScore !== undefined && report.overallScore < args.minScore) {
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error: unknown) {
  process.stderr.write(`harness-audit error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
