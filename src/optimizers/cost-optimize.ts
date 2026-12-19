import { RepoContext } from '../fs-scanner.js';
import { TOOL_VERSION } from '../i18n.js';
import type { CostOptimizeReport, Lang, OptimizationLever } from '../types.js';

const SDK_MARKERS: Array<{ dep: string; label: string }> = [
  { dep: '@anthropic-ai/sdk', label: 'Anthropic SDK' },
  { dep: 'openai', label: 'OpenAI SDK' },
  { dep: '@google/genai', label: 'Google GenAI SDK' },
  { dep: '@google/generative-ai', label: 'Google Generative AI SDK' },
  { dep: 'ai', label: 'Vercel AI SDK' },
  { dep: '@ai-sdk/anthropic', label: 'Vercel AI SDK (Anthropic)' },
  { dep: '@ai-sdk/openai', label: 'Vercel AI SDK (OpenAI)' },
  { dep: '@ai-sdk/google', label: 'Vercel AI SDK (Google)' },
  { dep: 'langchain', label: 'LangChain' },
];

export function runCostOptimize(repoPath: string, lang: Lang = 'en'): CostOptimizeReport {
  const ctx = new RepoContext(repoPath);

  // Measure always-on files loaded into every session before turn 1
  const alwaysOnCandidates: Array<string> = [];
  for (const rootBrief of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md']) {
    if (ctx.hasFile(rootBrief)) {alwaysOnCandidates.push(rootBrief);}
  }
  for (const rf of ctx.findFiles((f) => /^\.claude\/rules\/.+\.md$/.test(f))) {
    const body = ctx.readText(rf) ?? '';
    if (!/^---[\s\S]*?\bpaths\s*:/m.test(body)) {alwaysOnCandidates.push(rf);}
  }
  for (const mdc of ctx.findFiles((f) => /^\.cursor\/rules\/.+\.mdc$/.test(f))) {
    const body = ctx.readText(mdc) ?? '';
    if (/alwaysApply:\s*true/.test(body)) {alwaysOnCandidates.push(mdc);}
  }
  for (const agyRule of ctx.findFiles((f) => /^\.agents\/rules\/.+\.md$/.test(f))) {
    alwaysOnCandidates.push(agyRule);
  }

  const alwaysOnFiles = alwaysOnCandidates.map((file) => {
    const bytes = Buffer.byteLength(ctx.readText(file) ?? '', 'utf8');
    return { file, bytes, tokensEst: Math.ceil(bytes / 4) };
  });
  const alwaysOnBytes = alwaysOnFiles.reduce((sum, f) => sum + f.bytes, 0);
  const alwaysOnTokensEst = Math.ceil(alwaysOnBytes / 4);

  // Detect LLM SDK usage in manifests and source files
  const detectedSdkProviders = SDK_MARKERS.flatMap((m) => (ctx.hasDependency(m.dep) ? [m.label] : []));
  const sampledSource = ctx.sourceFiles.slice(0, 80);
  let usesCaching = false;
  let usesBatchApi = false;
  let usesEffortControl = false;
  let usesMultiTierModels = false;
  const flagshipModelHits: Array<string> = [];

  for (const file of sampledSource) {
    const text = ctx.readText(file);
    if (!text) {continue;}
    if (/\b(?:cache_control|cachedContent|cachedContents|prompt_cache_key)\b/.test(text)) {usesCaching = true;}
    if (/\b(?:batches\.create|messages\/batches|batchGenerateContent)\b/.test(text)) {usesBatchApi = true;}
    if (/\b(?:reasoning_effort|thinkingBudget|thinking_config|effort\s*:\s*['"](?:low|medium|high)['"])\b/.test(text)) {usesEffortControl = true;}
    const models = text.match(/\b(?:claude-(?:opus|sonnet|haiku)|gpt-[456]\.[0-9]|gemini-[234]|o[134]-mini|grok-4|jev)\S*/gi) ?? [];
    if (new Set(models.map((m) => m.toLowerCase())).size >= 2) {usesMultiTierModels = true;}
    if (models.some((m) => /opus|gpt-6\.1|gpt-5|carbon|pro/i.test(m))) {flagshipModelHits.push(file);}
  }

  const skillCount = ctx.findFiles((f) => /(^|\/)\.(?:claude|agents|codex|cursor|gemini)\/skills?\/.+\/SKILL\.md$/.test(f)).length;
  const mcpConfigCount = ['.mcp.json', '.cursor/mcp.json', '.agents/mcp_config.json'].filter((f) => ctx.hasFile(f)).length;

  const levers: Array<OptimizationLever> = [
    {
      id: 'cost.prompt-caching',
      rank: 1,
      impact: usesCaching ? 'low' : 'high',
      estimatedSavings: '50–90% on repeated system & repo prefixes',
      title: {
        en: 'Enable Prefix & Context Caching across providers',
        pl: 'Włącz cache prefiksu i kontekstu u dostawców LLM',
      },
      evidence: [
        usesCaching
          ? 'Prompt caching markers (`cache_control` / `cachedContent` / `prompt_cache_key`) detected in source.'
          : detectedSdkProviders.length > 0
            ? `LLM SDKs detected (${detectedSdkProviders.join(', ')}) with no explicit caching markers found in sampled source.`
            : 'Keep static instructions at the top of system/root prompts so automatic & explicit prefix caches stay warm.',
      ],
      action: {
        en: 'Place stable repo rules, schemas, and tool definitions at the prompt prefix; set Anthropic `cache_control: { type: "ephemeral" }`, OpenAI `prompt_cache_key`, or Gemini `cachedContents`.',
        pl: 'Umieść stałe reguły repo, schematy i definicje narzędzi na początku promptu; ustaw `cache_control: { type: "ephemeral" }` (Anthropic), `prompt_cache_key` (OpenAI) lub `cachedContents` (Gemini).',
      },
      harnessSupport: ['Claude Code', 'Codex', 'Antigravity (agy)', 'Anthropic/OpenAI/Gemini API'],
    },
    {
      id: 'cost.always-on-trimming',
      rank: 2,
      impact: alwaysOnTokensEst > 2500 ? 'high' : alwaysOnTokensEst > 1200 ? 'medium' : 'low',
      estimatedSavings: alwaysOnTokensEst > 2500 ? `~${Math.round(alwaysOnTokensEst * 0.45)} tokens/turn saved` : '10–25% context overhead reduction',
      title: {
        en: 'Trim always-on context & move playbooks into progressive-disclosure SKILL.md',
        pl: 'Odetnij stały narzut kontekstu i przenieś procedury do SKILL.md (ładowanie na żądanie)',
      },
      evidence: [
        `Always-on instruction footprint: ~${alwaysOnTokensEst} tokens (${(alwaysOnBytes / 1024).toFixed(1)} KiB across ${alwaysOnFiles.length} file(s))`,
        `On-demand skills detected: ${skillCount}; project MCP config files: ${mcpConfigCount}`,
      ],
      action: {
        en: 'Keep root `AGENTS.md` <= 150 lines, `GEMINI.md` well under 24 KiB, attach `paths:` / `globs:` to scoped rules, and move specialist checklists into `.agents/skills/<name>/SKILL.md` or `.claude/skills/`.',
        pl: 'Utrzymuj `AGENTS.md` <= 150 linii, `GEMINI.md` wyraźnie poniżej 24 KiB, dodaj `paths:` / `globs:` do reguł i przenieś specjalistyczne checklisty do `.agents/skills/<nazwa>/SKILL.md` lub `.claude/skills/`.',
      },
      harnessSupport: ['Claude Code', 'Codex', 'Antigravity (agy)', 'Cursor'],
    },
    {
      id: 'cost.plan-execute-routing',
      rank: 3,
      impact: flagshipModelHits.length > 0 && !usesMultiTierModels ? 'high' : 'medium',
      estimatedSavings: '40–75% via Plan→Execute & cheap executor routing',
      title: {
        en: 'Split Plan vs Execute tiers & route bounded tasks to fast models',
        pl: 'Rozdziel planowanie od wykonania i kieruj proste zadania do szybkich modeli',
      },
      evidence: [
        usesMultiTierModels
          ? 'Multiple model tiers detected in repository source.'
          : flagshipModelHits.length > 0
            ? `Flagship model references in ${flagshipModelHits.slice(0, 3).join(', ')} without a secondary cheap tier.`
            : 'Use a frontier planner once and execute mechanical steps on faster/cheaper executors.',
      ],
      action: {
        en: 'Plan with Claude Opus 5.5 / Gemini 4 Carbon / GPT-6.1 Pro, then execute bounded diffs on Sonnet / Gemini 4 Neon or Hydrogen / GPT-6.1-mini / Jev ($0.042/Mtok) for classification & extraction.',
        pl: 'Planuj na Claude Opus 5.5 / Gemini 4 Carbon / GPT-6.1 Pro, a powtarzalne zmiany wykonuj na Sonnet / Gemini 4 Neon lub Hydrogen / GPT-6.1-mini / Jev ($0.042/Mtok) do klasyfikacji i ekstrakcji.',
      },
      harnessSupport: ['Antigravity Orchestrator (Carbon→Neon)', 'Claude Code subagents', 'Codex profiles', 'API routers'],
    },
    {
      id: 'cost.reasoning-effort',
      rank: 4,
      impact: usesEffortControl ? 'low' : 'medium',
      estimatedSavings: '25–50% output reasoning token reduction',
      title: {
        en: 'Calibrate thinking / reasoning effort per task complexity',
        pl: 'Dobieraj poziom wysiłku rozumowania (effort/thinking) do złożoności zadania',
      },
      evidence: [
        usesEffortControl
          ? 'Explicit reasoning effort / thinking budget configuration detected.'
          : 'No explicit reasoning effort / thinking budget controls detected in sampled files.',
      ],
      action: {
        en: 'Use low/medium effort for mechanical refactors, formatting, and test scaffolding; reserve high/xhigh effort for architecture, debugging, and security audits.',
        pl: 'Używaj trybu low/medium dla mechanicznych refaktorów, formatowania i testów; zostaw high/xhigh na architekturę, debugowanie i audyty bezpieczeństwa.',
      },
      harnessSupport: ['Claude Code adaptive thinking', 'Codex reasoning_effort', 'Antigravity (Low/Medium/High/xhigh)'],
    },
    {
      id: 'cost.batch-api',
      rank: 5,
      impact: usesBatchApi ? 'low' : 'medium',
      estimatedSavings: '50% flat discount on offline & eval workloads',
      title: {
        en: 'Move offline evals, migrations, and bulk classification to Async Batch APIs',
        pl: 'Przenieś ewaluacje offline, migracje i masowe klasyfikacje na Async Batch API',
      },
      evidence: [
        usesBatchApi
          ? 'Batch API usage detected in source.'
          : 'No Batch API integration found — offline eval suites, translation jobs, and bulk labeling qualify for 50% off.',
      ],
      action: {
        en: 'Route non-interactive eval runs and bulk content/code transforms to Anthropic Message Batches, OpenAI Batch API, or Gemini Batch API.',
        pl: 'Przekieruj nieinteraktywne przebiegi ewaluacji oraz masowe transformacje treści/kodu na Anthropic Message Batches, OpenAI Batch API lub Gemini Batch API.',
      },
      harnessSupport: ['Anthropic API', 'OpenAI API', 'Gemini API'],
    },
  ];

  const highCount = levers.filter((l) => l.impact === 'high').length;
  const medCount = levers.filter((l) => l.impact === 'medium').length;
  const score = Math.max(20, Math.min(100, 100 - highCount * 22 - medCount * 9));

  return {
    command: 'cost-optimize',
    schemaVersion: '1.0.0',
    toolVersion: TOOL_VERSION,
    auditedAt: new Date().toISOString(),
    repoPath: ctx.root,
    repoName: ctx.repoName,
    lang,
    score,
    alwaysOnTokensEst,
    alwaysOnBytes,
    alwaysOnFiles,
    detectedSdkProviders,
    levers,
    modelRoutingPlaybook: {
      en: 'Cross-harness equivalent of `/claude-api cost-optimize`: combine prefix caching + <=150-line root brief + Carbon/Opus planning → Neon/Sonnet/Hydrogen/Jev execution + 50% Batch APIs.',
      pl: 'Wieloagentowy odpowiednik `/claude-api cost-optimize`: połącz cache prefiksu + główny plik <=150 linii + planowanie Carbon/Opus → wykonanie Neon/Sonnet/Hydrogen/Jev + 50% tańsze Batch API.',
    },
  };
}
