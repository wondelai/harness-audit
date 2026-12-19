import { RepoContext } from '../fs-scanner.js';
import { TOOL_VERSION } from '../i18n.js';
import { isJsonObject, parseJson } from '../json.js';
import type { Lang, LatencyOptimizeReport, OptimizationLever } from '../types.js';

export function runLatencyOptimize(repoPath: string, lang: Lang = 'en'): LatencyOptimizeReport {
  const ctx = new RepoContext(repoPath);

  // 1. Detect cold-start MCP launchers (`npx -y` / `uvx`) across all harnesses
  const coldStartMcpServers: Array<string> = [];
  for (const mcpFile of ['.mcp.json', '.cursor/mcp.json', '.agents/mcp_config.json']) {
    const raw = ctx.readText(mcpFile);
    if (!raw) {continue;}
    const parsed = parseJson(raw);
    if (!isJsonObject(parsed)) {continue;}
    const servers = parsed['mcpServers'];
    if (!isJsonObject(servers)) {continue;}
    for (const [name, cfg] of Object.entries(servers)) {
      if (!isJsonObject(cfg)) {continue;}
      const cmd = typeof cfg['command'] === 'string' ? cfg['command'] : '';
      const args = Array.isArray(cfg['args']) ? cfg['args'].map(String).join(' ') : '';
      if (/^(?:npx|bunx|uvx)$/.test(cmd) || /\bnpx\s+-y\b/.test(`${cmd} ${args}`)) {
        coldStartMcpServers.push(`${mcpFile}:${name} (${cmd})`);
      }
    }
  }

  // 2. Detect slow full-suite commands inside Stop / PostToolUse hooks
  const stopHookCommands: Array<string> = [];
  const claudeSettingsRaw = ctx.readText('.claude/settings.json') ?? '';
  const agyHooksRaw = ctx.readText('.agents/hooks.json') ?? '';
  for (const [file, raw] of [['.claude/settings.json', claudeSettingsRaw], ['.agents/hooks.json', agyHooksRaw]] as const) {
    if (!raw) {continue;}
    const heavyMatches = raw.match(/"command"\s*:\s*"([^"]+)"/g) ?? [];
    for (const m of heavyMatches) {
      const cmd = m.replace(/^"command"\s*:\s*"/, '').replace(/"$/, '');
      if (/\b(?:playwright|e2e|build|verify|cypress)\b/i.test(cmd) && !/test:changed|--changed|--related/i.test(cmd)) {
        stopHookCommands.push(`${file}: ${cmd.slice(0, 72)}`);
      }
    }
  }

  // 3. Detect sequential LLM await waterfalls in source code
  const sequentialAwaitFiles: Array<string> = [];
  for (const file of ctx.sourceFiles.slice(0, 80)) {
    const text = ctx.readText(file);
    if (!text) {continue;}
    const hasLoopAwaitLlm =
      /for\s*\([^)]*\)\s*\{[\s\S]{0,400}await\s+[\w.]*(?:messages\.create|completions\.create|generateContent|generateText|streamText)/m.test(text);
    const consecutiveLlmAwaits =
      (text.match(/await\s+[\w.]*(?:messages\.create|completions\.create|generateContent|generateText)\s*\(/g) ?? []).length >= 2 &&
      !/Promise\.(?:all|allSettled)\s*\(/.test(text);
    if (hasLoopAwaitLlm || consecutiveLlmAwaits) {
      sequentialAwaitFiles.push(file);
    }
  }

  const rootBriefBytes = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']
    .map((f) => Buffer.byteLength(ctx.readText(f) ?? '', 'utf8'))
    .reduce((a, b) => a + b, 0);

  const levers: Array<OptimizationLever> = [
    {
      id: 'latency.mcp-cold-start',
      rank: 1,
      impact: coldStartMcpServers.length > 0 ? 'high' : 'low',
      estimatedSavings: coldStartMcpServers.length > 0 ? '1.5–8s per session startup' : 'Clean startup path',
      title: {
        en: 'Eliminate MCP cold-start spawns (`npx -y` / `uvx`) in favor of Streamable HTTP or pre-installed binaries',
        pl: 'Wyeliminuj zimne starty MCP (`npx -y` / `uvx`) na rzecz Streamable HTTP lub lokalnych binarek',
      },
      evidence:
        coldStartMcpServers.length > 0
          ? [`Cold-start stdio MCP launchers: ${coldStartMcpServers.join(', ')}`]
          : ['No `npx -y` / `uvx` cold-start MCP launchers detected in project MCP configs.'],
      action: {
        en: 'Prefer remote Streamable HTTP (`/mcp`) servers or globally pre-installed binaries over `npx -y` stdio downloads on every session boot.',
        pl: 'Używaj zdalnych serwerów Streamable HTTP (`/mcp`) lub lokalnie zainstalowanych binarek zamiast pobierania przez `npx -y` przy każdym starcie sesji.',
      },
      harnessSupport: ['Claude Code', 'Antigravity (agy)', 'Codex', 'Cursor'],
    },
    {
      id: 'latency.fast-inner-loop-hooks',
      rank: 2,
      impact: stopHookCommands.length > 0 ? 'high' : 'medium',
      estimatedSavings: '15–90s per agent turn in Stop/PostToolUse hooks',
      title: {
        en: 'Scope Stop & PostToolUse hooks to changed files (`test:changed` / targeted lint)',
        pl: 'Zawęź hooki Stop i PostToolUse do zmienionych plików (`test:changed` / celowany lint)',
      },
      evidence:
        stopHookCommands.length > 0
          ? [`Heavy hook command(s) blocking turn completion: ${stopHookCommands.join('; ')}`]
          : ['Ensure inner-loop hooks stay under ~5s; reserve full build/E2E suites for pre-PR verification.'],
      action: {
        en: 'Run fast file-scoped formatter/linter in `PostToolUse` and diff-scoped unit tests (`test:changed` / `--related`) in `Stop` hooks, deferring full E2E/builds to CI or final verify.',
        pl: 'Uruchamiaj szybki formatter/linter per plik w `PostToolUse` i testy tylko dla diffa (`test:changed` / `--related`) w hooku `Stop`, odkładając pełne E2E/build do końcowej weryfikacji lub CI.',
      },
      harnessSupport: ['Claude Code hooks', 'Antigravity .agents/hooks.json', 'Cursor hooks'],
    },
    {
      id: 'latency.parallel-fanout',
      rank: 3,
      impact: sequentialAwaitFiles.length > 0 ? 'high' : 'medium',
      estimatedSavings: '2–5× lower wall-clock latency on multi-call workflows',
      title: {
        en: 'Replace sequential LLM/tool `await` waterfalls with parallel fan-out',
        pl: 'Zastąp sekwencyjne kaskady `await` równoległym fan-outem',
      },
      evidence:
        sequentialAwaitFiles.length > 0
          ? [`Potential sequential LLM await waterfall(s) in: ${sequentialAwaitFiles.slice(0, 5).join(', ')}`]
          : ['No sequential LLM await loops detected in sampled source; keep independent agent reads/calls batched in one turn.'],
      action: {
        en: 'Batch independent API calls with `Promise.all` / `asyncio.gather`, and in agent sessions issue independent read-only tool calls or subagents (`workspace: "inherit"` in Antigravity, parallel Agent calls in Claude Code) in parallel.',
        pl: 'Równoleglij niezależne wywołania przez `Promise.all` / `asyncio.gather`, a w sesjach agentowych uruchamiaj niezależne odczyty i podagentów (`workspace: "inherit"` w Antigravity, równoległe wywołania w Claude Code) jednocześnie.',
      },
      harnessSupport: ['Antigravity run_workflow / parallel subagents', 'Claude Code parallel tools', 'Codex'],
    },
    {
      id: 'latency.ttft-and-fast-executors',
      rank: 4,
      impact: rootBriefBytes > 16 * 1024 ? 'medium' : 'low',
      estimatedSavings: 'Lower TTFT & 2–4× faster token generation on mechanical edits',
      title: {
        en: 'Minimize TTFT prefix size & route mechanical edits to low-latency executors',
        pl: 'Zmniejsz prefiks TTFT i kieruj mechaniczne edycje do modeli o niskim opóźnieniu',
      },
      evidence: [
        `Combined root brief payload: ${(rootBriefBytes / 1024).toFixed(1)} KiB (~${Math.ceil(rootBriefBytes / 4)} tokens prefilled before turn 1).`,
      ],
      action: {
        en: 'Stream responses for interactive UIs, keep root briefs compact for fast prompt prefill, and execute boilerplate edits on fast tiers (Gemini 4 Neon/Hydrogen, Claude Sonnet/Haiku, GPT-6.1-mini).',
        pl: 'Włącz streaming w interfejsach, trzymaj główne pliki instrukcji zwięzłe dla szybkiego prefillu i wykonuj rutynowe edycje na szybkich modelach (Gemini 4 Neon/Hydrogen, Claude Sonnet/Haiku, GPT-6.1-mini).',
      },
      harnessSupport: ['Claude Code', 'Antigravity (agy)', 'Codex', 'Streaming APIs'],
    },
  ];

  const highCount = levers.filter((l) => l.impact === 'high').length;
  const medCount = levers.filter((l) => l.impact === 'medium').length;
  const score = Math.max(20, Math.min(100, 100 - highCount * 24 - medCount * 10));

  return {
    command: 'latency-optimize',
    schemaVersion: '1.0.0',
    toolVersion: TOOL_VERSION,
    auditedAt: new Date().toISOString(),
    repoPath: ctx.root,
    repoName: ctx.repoName,
    lang,
    score,
    coldStartMcpServers,
    stopHookCommands,
    sequentialAwaitFiles,
    levers,
  };
}
