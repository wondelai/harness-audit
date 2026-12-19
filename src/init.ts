import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { allowedVerifySet, localDeployCommands, minimalVerifySet } from './capabilities.js';
import { RepoContext } from './fs-scanner.js';
import { lookup } from './lookup.js';
import type { InitAction, InitOptions, InitResult, SupportedTool } from './types.js';

const DEFAULT_TOOLS: Array<SupportedTool> = ['claude-code', 'cursor', 'codex', 'agy'];

export function normalizeToolName(raw: string): SupportedTool | undefined {
  const clean = raw.trim().toLowerCase();
  if (clean === 'claude-code' || clean === 'claude') {return 'claude-code';}
  if (clean === 'cursor') {return 'cursor';}
  if (clean === 'codex') {return 'codex';}
  if (clean === 'agy' || clean === 'antigravity') {return 'agy';}
  if (clean === 'opencode') {return 'opencode';}
  return undefined;
}

const INSTALL_COMMAND = {
  bun: 'bun install --frozen-lockfile',
  pnpm: 'pnpm install --frozen-lockfile',
  yarn: 'yarn install --frozen-lockfile',
  npm: 'npm ci',
  uv: 'uv sync',
  poetry: 'poetry install',
  pip: 'pip install -r requirements.txt',
  go: 'go mod download',
  cargo: 'cargo fetch',
  swiftpm: 'swift package resolve',
  pub: 'dart pub get',
  bundler: 'bundle install',
  composer: 'composer install',
  mix: 'mix deps.get',
};

function buildAgentsMd(ctx: RepoContext): string {
  const stack = ctx.stack;
  const install = stack.packageManagers.map((pm) => lookup(INSTALL_COMMAND, pm)).find(Boolean);
  const verify = minimalVerifySet(ctx.verify);
  const stackLine =
    [...stack.languages, ...stack.frameworks].join(' · ') || 'TODO: name the stack';
  const commandLines = [
    ...(install ? [install] : []),
    ...(verify.length > 0 ? verify : ['# TODO: the command that runs your static checks and tests']),
  ];

  return `# ${ctx.repoName}

${stackLine}.

## Verification Commands

Run these before concluding any change${verify.length > 0 ? ' (detected from this repository; correct any that are wrong)' : ''}:

\`\`\`bash
${commandLines.join('\n')}
\`\`\`

## Working Rules

1. **Plan before multi-file edits.** State files to touch, acceptance criteria, and the exact verification commands that prove completion.
2. **Protect the test oracle.** ${oracleRule(ctx)}
3. **Production is off-limits locally.** Never run production deploys, remote database migrations, or live external webhooks from a local agent session.
4. **Verify every claim.** Report the exact command run and its observed exit code; do not claim tests pass without running them.

## Architecture & Key Paths

- TODO: Document the 3–5 non-obvious invariants or directory boundaries an agent would otherwise get wrong.
- Keep this file under 150 lines; place directory-specific instructions in \`.claude/rules/*.md\` (with \`paths:\`) or \`.cursor/rules/*.mdc\` (with \`globs:\`).

## External Tools (MCP)

Do not copy stale server lists from blog posts. Discover verified official servers from the official MCP Registry (https://registry.modelcontextprotocol.io/) and pass credentials via \`\${VAR}\` / \`\${env:VAR}\` interpolation only.
`;
}

/**
 * A starter permission policy: the detected verify commands run without a prompt, and the commands
 * that reach production or rewrite history are denied.
 */
function buildClaudeSettings(ctx: RepoContext): string {
  const allow = allowedVerifySet(ctx).map((cmd) => `Bash(${cmd}:*)`);
  const deny: Array<string> = [];
  for (const command of localDeployCommands(ctx)) {
    deny.push(`Bash(${command}:*)`);
    // The platform CLI is reachable without the npx prefix and through bunx as well.
    const bare = /^npx (.+)$/.exec(command)?.[1];
    if (bare) {deny.push(`Bash(${bare}:*)`, `Bash(bunx ${bare}:*)`);}
  }
  // A rule matches from its first word on, so the flag is denied in front of the remote and after it.
  deny.push('Bash(git push --force*)', 'Bash(git push * --force*)', 'Bash(git push -f*)', 'Bash(git push * -f*)');
  // The local secret files of this stack, so an agent cannot read them into its context.
  // Named files, not `.env.*`: an agent has to be able to read `.env.example`.
  const secretFiles = ['.env', '.env.local', '.env.*.local', '.env.production', '.env.development'];
  if (ctx.hasAnyFile(['wrangler.toml', 'wrangler.jsonc', 'wrangler.json'])) {secretFiles.push('.dev.vars');}
  if (ctx.stack.frameworks.includes('Android')) {secretFiles.push('local.properties', 'secrets.properties', 'keystore.properties');}
  for (const f of secretFiles) {deny.push(`Read(./${f})`);}

  return `${JSON.stringify(
    {
      $schema: 'https://json.schemastore.org/claude-code-settings.json',
      permissions: { allow, deny },
    },
    null,
    2,
  )}\n`;
}

function buildClaudeMd(): string {
  return `@AGENTS.md
`;
}

function buildGeminiMd(): string {
  return `# Antigravity Workspace Adapter

Follow the canonical repository rules and verification commands in AGENTS.md.

- Keep each rule file under Antigravity's 24 KiB cap (and total rules well under 20,000 tokens).
- Use \`workspace: "share"\` (or \`"branch"\`) for parallel writers and \`"inherit"\` for read-only subagents.
- Never run production deploys or \`--remote\` writes unless explicitly instructed.
`;
}

function buildAgyHooksJson(ctx: RepoContext): string {
  const verifyCmd = minimalVerifySet(ctx.verify)[0] ?? 'npm test';
  const escapedVerifyCmd = verifyCmd
    .replaceAll('\\', String.raw`\\`)
    .replaceAll("'", String.raw`\'`)
    .replaceAll('"', String.raw`\"`)
    .replaceAll('$', String.raw`\$`)
    .replaceAll('`', String.raw`\``);
  const preToolCmd = String.raw`node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8')||'{}');const cmd=(d.toolCall&&d.toolCall.args&&d.toolCall.args.CommandLine)||'';if(/git\s+push\s+.*(--force|-f\b)|wrangler\s+deploy|--remote\b/.test(cmd)){console.log(JSON.stringify({decision:'deny',reason:'Blocked destructive or remote command by .agents/hooks.json safety-gate'}));}else{console.log('{}');}"`;
  return `${JSON.stringify(
    {
      'safety-gate': {
        PreToolUse: [
          {
            matcher: 'run_command',
            hooks: [
              {
                type: 'command',
                command: preToolCmd,
                timeout: 10,
              },
            ],
          },
        ],
      },
      'verify-stop': {
        Stop: [
          {
            type: 'command',
            command: `node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8')||'{}');if(d.continuationActive){console.log(JSON.stringify({decision:'allow'}));process.exit(0);}const {spawnSync}=require('child_process');const r=spawnSync('${escapedVerifyCmd}',{shell:true,stdio:'pipe'});if(r.status!==0){console.log(JSON.stringify({decision:'continue',reason:'Verification command failed; fix before stopping.'}));}else{console.log(JSON.stringify({decision:'allow'}));}"`,
            timeout: 60,
          },
        ],
      },
    },
    null,
    2,
  )}\n`;
}

function buildHarnessOptimizeSkill(): string {
  return `---
name: harness-optimize
description: Audit repository coding-agent harnesses with npx harness-audit and optimize application LLM prompts/evals with npx prompt-eval across Claude Code, Codex, and Antigravity (agy).
---

# Repository Harness vs Application LLM Prompt Eval Split

Keep repository coding-agent hygiene and application LLM prompt evaluation cleanly separated:

## 1. Repository Coding-Agent Harness (\`npx harness-audit\`)

1. \`npx harness-audit\` — 30-check 6-station Autonomy Ladder audit (L0–L5: Intent, Harness, Loop, Graph, Verification, Release).
2. \`npx harness-audit --deep --provider agy\` (or \`claude\` / \`codex\`) — Qualitative architecture & instruction review.
3. \`npx harness-audit init --tools claude-code,codex,agy\` — Scaffolds \`AGENTS.md\`, \`GEMINI.md\`, \`.agents/hooks.json\`, and testing rules.

## 2. Application LLM Prompts, Cost, Latency & Evals (\`npx prompt-eval\`)

1. \`npx prompt-eval audit --diff\` — Prompt injection boundaries, native \`json_schema\`/\`responseSchema\`, prefix caching, and read-only unified diffs.
2. \`npx prompt-eval cost\` — Prefix caching, Batch API (-50%), reasoning effort, and frontier→executor/Jev routing.
3. \`npx prompt-eval latency\` — Sequential \`for..await\` LLM waterfalls, blocking non-streaming routes, and TTFT prefixes.
4. \`npx prompt-eval build-eval --write && npx prompt-eval hillclimb\` — 70/30 \`train\`/\`test\` eval harness + single-variable hillclimbing gated on held-out \`test\` score.
`;
}

function buildOpenCodeJson(): string {
  return `${JSON.stringify(
    {
      $schema: 'https://opencode.ai/config.json',
      instructions: ['AGENTS.md'],
      mcp: {},
      permission: {
        bash: 'ask',
      },
    },
    null,
    2,
  )}\n`;
}

/** "Do not weaken the tests", in the constructs of the repository's own language. */
function oracleRule(ctx: RepoContext): string {
  const langs = ctx.stack.languages;
  if (langs[0] === 'Swift') {return 'Never add `XCTSkip`, disabled tests, `// swiftlint:disable` or assertions on constants (`XCTAssertTrue(true)`) to make checks green.';}
  if (langs[0] === 'Kotlin' || langs[0] === 'Java') {return 'Never add `@Ignore` / `@Disabled`, `@Suppress` or assertions on constants (`assertTrue(true)`) to make checks green.';}
  if (langs[0] === 'Python') {return 'Never add `@pytest.mark.skip`, `# type: ignore` or assertions on constants (`assert True`) to make checks green.';}
  if (langs[0] === 'Go') {return 'Never add `t.Skip()` or assertions that cannot fail to make checks green.';}
  return 'Never add `.skip()`, `.only()`, `@ts-ignore`, or tautological assertions (`expect(true).toBe(true)`) to make checks green.';
}

/** Where this stack keeps its tests, as globs for a path-scoped rule. */
function testGlobs(ctx: RepoContext): Array<string> {
  // Every language the repository is written in: a Swift app with a TypeScript backend has both.
  const langs = ctx.stack.languages;
  const globs: Array<string> = [];
  if (langs.includes('Swift')) {globs.push('Tests/**', '**/*Tests.swift', '**/*UITests/**');}
  if (langs.includes('Kotlin') || langs.includes('Java')) {globs.push('**/src/test/**', '**/src/androidTest/**');}
  if (langs.includes('Go')) {globs.push('**/*_test.go');}
  if (langs.includes('Python')) {globs.push('tests/**', '**/test_*.py', '**/*_test.py');}
  if (langs.includes('Rust')) {globs.push('tests/**', 'src/**/tests.rs');}
  if (langs.includes('Dart')) {globs.push('test/**', 'integration_test/**');}
  if (langs.includes('TypeScript') || langs.includes('JavaScript') || globs.length === 0) {globs.push('**/*.test.*', '**/*.spec.*', 'tests/**', '__tests__/**');}
  return [...new Set(globs)];
}

function buildClaudeTestingRule(ctx: RepoContext): string {
  return `---
paths:
${testGlobs(ctx).map((g) => `  - "${g}"`).join('\n')}
---

# Testing Rules

- Pin observable behavior against hand-computed expected values — never assert on a constant or re-derive the expected output with the expression under test.
- ${oracleRule(ctx)} A skipped test needs a linked tracking issue.
- Prefer real temporary fixtures or isolated test state over mocking the module under test.
`;
}

function buildCursorTestingRule(ctx: RepoContext): string {
  return `---
description: Testing discipline and oracle hygiene for automated test suites
globs: "${testGlobs(ctx).join(',')}"
alwaysApply: false
---

# Testing Rules

- Pin observable behavior against hand-computed expected values — never write tautological assertions.
- Never commit \`.only()\` or leave unlinked \`.skip()\` tests.
- Prefer real temporary fixtures or isolated test state over mocking the module under test.
`;
}

function buildPrTemplate(ctx: RepoContext): string {
  const commands = minimalVerifySet(ctx.verify);
  const rows = commands.length > 0 ? commands.map((c) => `| \`${c}\` | |`) : ['| `<the command that runs your tests and static checks>` | |'];
  return `## Summary

- What changed and why:

## Verification Evidence

Paste the result of each command you ran (exit code and the last lines of output).

| Command | Result |
| --- | --- |
${rows.join('\n')}

## Risk & Escalation Check

- [ ] Does NOT weaken or skip existing tests/assertions
- [ ] Touches auth, payments, schema migrations, secrets, or CI workflows? (If yes, request code-owner line-by-line review)
- [ ] Rollback plan noted if stateful/migration change:
`;
}

/**
 * The tools to scaffold for: what was asked for, else the tools the repository already uses, else
 * all of them. A repository that has never seen Cursor is not handed `.cursor/rules`.
 */
function toolsFor(ctx: RepoContext, options: InitOptions): Array<SupportedTool> {
  if (options.tools && options.tools.length > 0) {return options.tools;}
  const detected = ctx.stack.detectedTools;
  return detected.length > 0 ? detected : DEFAULT_TOOLS;
}

/**
 * The files `init` would write for this repository, without writing them. An existing file is
 * always `skip` unless `force` is set.
 */
export function planInit(ctx: RepoContext, options: InitOptions = {}): Array<InitAction> {
  const force = Boolean(options.force);
  const tools = toolsFor(ctx, options);

  const candidates: Array<{ path: string; content: string }> = [];
  const advice: Array<InitAction> = [];

  // CLAUDE.md already holds the brief: a generated AGENTS.md beside it would be a second, emptier
  // source. The move is the owner's (it rewrites their file), so init says how and writes nothing.
  const claudeOnly = existsSync(join(ctx.root, 'CLAUDE.md')) && !existsSync(join(ctx.root, 'AGENTS.md'));
  if (claudeOnly) {
    advice.push({
      path: 'AGENTS.md',
      action: 'skip',
      reason: 'CLAUDE.md already holds the brief. To serve Codex and Cursor too: `git mv CLAUDE.md AGENTS.md`, then create a one-line CLAUDE.md containing `@AGENTS.md`',
      content: '',
    });
  } else {
    candidates.push({ path: 'AGENTS.md', content: buildAgentsMd(ctx) });
  }

  if (tools.includes('claude-code')) {
    if (!claudeOnly) {candidates.push({ path: 'CLAUDE.md', content: buildClaudeMd() });}
    candidates.push({ path: '.claude/rules/testing.md', content: buildClaudeTestingRule(ctx) }, { path: '.claude/settings.json', content: buildClaudeSettings(ctx) });
  }

  if (tools.includes('cursor')) {
    candidates.push({ path: '.cursor/rules/testing.mdc', content: buildCursorTestingRule(ctx) });
  }

  if (tools.includes('agy')) {
    candidates.push(
      { path: 'GEMINI.md', content: buildGeminiMd() },
      { path: '.agents/hooks.json', content: buildAgyHooksJson(ctx) },
      { path: '.agents/skills/harness-optimize/SKILL.md', content: buildHarnessOptimizeSkill() },
    );
  }

  if (tools.includes('opencode')) {
    candidates.push({ path: 'opencode.json', content: buildOpenCodeJson() });
  }

  if (
    !ctx.hasAnyFile([
      '.github/pull_request_template.md',
      '.github/PULL_REQUEST_TEMPLATE.md',
      'docs/pull_request_template.md',
    ])
  ) {
    candidates.push({ path: '.github/pull_request_template.md', content: buildPrTemplate(ctx) });
  }

  const ci = buildCiWorkflow(ctx);
  if (ci) {candidates.push({ path: '.github/workflows/ci.yml', content: ci });}

  return [...advice, ...candidates.map(planOne)];

  function planOne(item: { path: string; content: string }): InitAction {
    // On disk, not just in the scan: a gitignored local file must not be overwritten either.
    const alreadyExists = existsSync(join(ctx.root, item.path));
    if (alreadyExists && !force) {
      return { path: item.path, action: 'skip', reason: 'already exists (pass --force to overwrite)', content: item.content };
    }
    const action: InitAction['action'] = alreadyExists ? 'overwrite' : 'create';
    // A file git ignores is written but never shared: say so where the plan is read.
    const ignored = ctx.ignoredPaths([item.path]).size > 0;
    const note = ignored ? ` — git ignores this path here, so it will not be committed; un-ignore it first (e.g. \`.claude/*\` plus \`!.claude/settings.json\`)` : '';
    return { path: item.path, action, reason: `would ${action}${note}`, content: item.content };
  }
}

/**
 * A pull-request gate for a JavaScript repository that has no CI at all, built from the install
 * and verify commands the audit detected. Other stacks need a toolchain setup this tool cannot
 * guess safely, so they get the advice in the report instead of a file.
 */
function buildCiWorkflow(ctx: RepoContext): string | undefined {
  if (ctx.ci.files.length > 0 || !ctx.packageJson) {return undefined;}
  const verify = minimalVerifySet(ctx.verify);
  const lockfiles = {
    bun: ['bun.lock', 'bun.lockb'],
    pnpm: ['pnpm-lock.yaml'],
    yarn: ['yarn.lock'],
    npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  };
  const pm = ctx.stack.packageManagers.find((p): p is keyof typeof lockfiles => Object.hasOwn(lockfiles, p));
  if (verify.length === 0 || !pm) {return undefined;}
  // A workflow that cannot run is worse than none: `npm ci` needs a lockfile, pnpm/action-setup needs
  // a version to install, and an Ubuntu runner cannot run `xcodebuild` or a Gradle wrapper it never set up.
  const lockfile = lockfiles[pm];
  if (!lockfile.some((f) => ctx.hasFile(f))) {return undefined;}
  if (pm === 'pnpm' && !ctx.packageJson?.packageManager?.startsWith('pnpm')) {return undefined;}
  if (!verify.every((c) => /^(?:npm|pnpm|yarn|bun|npx|bunx|vp|node)\b/.test(c))) {return undefined;}
  const nodeVersion = ctx.hasFile('.node-version') ? 'node-version-file: .node-version' : ctx.hasFile('.nvmrc') ? 'node-version-file: .nvmrc' : 'node-version: 22';
  const setup =
    pm === 'bun'
      ? ['      - uses: oven-sh/setup-bun@v2']
      : [
          ...(pm === 'pnpm' ? ['      - uses: pnpm/action-setup@v4'] : []),
          '      - uses: actions/setup-node@v4',
          '        with:',
          `          ${nodeVersion}`,
        ];
  return [
    'name: CI',
    '',
    'on:',
    '  pull_request:',
    '  push:',
    '    branches: [main, master]',
    '',
    'jobs:',
    '  verify:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@v4',
    ...setup,
    `      - run: ${INSTALL_COMMAND[pm]}`,
    ...verify.map((c) => `      - run: ${c}`),
    '',
  ].join('\n');
}

export function initHarness(repoPath: string, options: InitOptions = {}): InitResult {
  const ctx = new RepoContext(repoPath);
  const dryRun = Boolean(options.dryRun);
  const tools = toolsFor(ctx, options);

  const actions = planInit(ctx, options).map((item): InitAction => {
    if (item.action === 'skip' || dryRun) {return item;}
    const fullPath = join(ctx.root, item.path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, item.content, 'utf8');
    return { ...item, reason: item.action === 'overwrite' ? 'overwritten (--force)' : 'created' };
  });

  return {
    repoPath: ctx.root,
    dryRun,
    tools,
    actions,
  };
}
