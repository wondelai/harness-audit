import { invokeDeepReviewPrompt } from '../deep.js';
import { RepoContext } from '../fs-scanner.js';
import { TOOL_VERSION } from '../i18n.js';
import type {
  DeepReviewResult,
  PromptAuditDiff,
  PromptAuditIssue,
  PromptAuditOptions,
  PromptAuditReport,
} from '../types.js';

const LEGACY_COT_PATTERNS: Array<{ rx: RegExp; label: string }> = [
  { rx: /\bthink\s+step[- ]by[- ]step\b/i, label: 'think step-by-step' },
  { rx: /\blet'?s\s+think\s+step[- ]by[- ]step\b/i, label: "let's think step-by-step" },
  { rx: /<scratchpad>|<\/scratchpad>/i, label: '<scratchpad>' },
  { rx: /\bshow your chain[- ]of[- ]thought\b/i, label: 'chain-of-thought override' },
];

const ASPIRATIONAL_FILLER: Array<{ rx: RegExp; label: string }> = [
  { rx: /\bwrite clean(,|\s+and)?\s+(maintainable\s+)?code\b/i, label: 'write clean code' },
  { rx: /\bfollow (industry\s+)?best practices\b/i, label: 'follow best practices' },
  { rx: /\bensure high[- ]quality\b/i, label: 'ensure high quality' },
  { rx: /\byou are (?:a |an )?(?:world[- ]class|expert|10x|senior principal)\b/i, label: 'persona fluff' },
  { rx: /\bdo your best\b|\btry hard\b|\btake a deep breath\b/i, label: 'motivational cliché' },
];

const RAW_JSON_BEGGING = /\b(?:return|output|respond with)\s+(?:valid\s+)?json\s+only\b|\bdo not wrap in markdown\b|\bno markdown (?:code )?fences\b/i;
const VOLATILE_PREFIX = /\b(?:Date\.now\(\)|new Date\(\)|Math\.random\(\)|crypto\.randomUUID\(\)|\{\{\s*(?:timestamp|now|date|uuid)\s*\}\}|\$\{\s*(?:now|timestamp|date)\s*\})/i;
const UNTRUSTED_INTERPOLATION = /\$\{\s*(?:user(?:Input|Prompt|Message|Query)|req\.(?:body|query|params)|input|prompt|message)\b|f["'][^"']*\{\s*(?:user_?(?:input|prompt|message|query)|request\.)/i;

function isPromptCandidate(relPath: string): boolean {
  if (/^(AGENTS|CLAUDE|GEMINI)\.md$/.test(relPath)) {return true;}
  if (relPath === '.github/copilot-instructions.md') {return true;}
  if (/^\.(?:claude|agents|cursor)\/(?:rules|commands|agents)\/.+\.(?:md|mdc)$/.test(relPath)) {return true;}
  if (/(^|\/)\.(?:claude|agents|codex|cursor|gemini)\/skills?\/.+\/SKILL\.md$/.test(relPath)) {return true;}
  if (/(^|\/)prompts?\/.+\.(?:md|txt|ts|js|mjs|py)$/i.test(relPath)) {return true;}
  return false;
}

function isSourcePromptFile(ctx: RepoContext, relPath: string): boolean {
  if (!/\.(?:ts|tsx|js|jsx|mjs|py)$/.test(relPath)) {return false;}
  if (/(^|\/)(?:tests?|__tests__|fixtures?|mocks?|dist|build)\//.test(relPath)) {return false;}
  const text = ctx.readText(relPath);
  if (!text) {return false;}
  return /\b(?:systemInstruction|system_prompt|systemPrompt|messages\.create|chat\.completions\.create|generateContent)\b/.test(text);
}

function buildUnifiedDiff(file: string, beforeText: string, afterText: string): PromptAuditDiff | null {
  if (beforeText === afterText) {return null;}
  const beforeLines = beforeText.split(/\r?\n/);
  const afterLines = afterText.split(/\r?\n/);
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  const hunks: Array<string> = [`--- a/${file}`, `+++ b/${file}`];
  let changed = 0;

  let i = 0;
  while (i < maxLen) {
    const b = beforeLines[i];
    const a = afterLines[i];
    if (b === a) {
      i++;
      continue;
    }
    const start = Math.max(0, i - 1);
    const removed: Array<string> = [];
    const added: Array<string> = [];
    let j = i;
    while (j < maxLen && beforeLines[j] !== afterLines[j]) {
      if (beforeLines[j] !== undefined) {removed.push(beforeLines[j] ?? '');}
      if (afterLines[j] !== undefined) {added.push(afterLines[j] ?? '');}
      j++;
    }
    changed += removed.length + added.length;
    const contextBefore = start < i && beforeLines[start] !== undefined ? [` ${beforeLines[start]}`] : [];
    const contextAfter = j < beforeLines.length && beforeLines[j] !== undefined ? [` ${beforeLines[j]}`] : [];
    hunks.push(
      `@@ -${start + 1},${contextBefore.length + removed.length + contextAfter.length} +${start + 1},${contextBefore.length + added.length + contextAfter.length} @@`,
      ...contextBefore,
      ...removed.map((l) => `-${l}`),
      ...added.map((l) => `+${l}`),
      ...contextAfter,
    );
    i = j;
  }

  if (changed === 0) {return null;}
  return { file, unified: hunks.join('\n'), linesChanged: changed };
}

function cleanLineForDiff(line: string): string | null {
  for (const p of LEGACY_COT_PATTERNS) {
    if (p.rx.test(line)) {return null;}
  }
  for (const p of ASPIRATIONAL_FILLER) {
    if (p.rx.test(line) && !/`[^`]+`/.test(line)) {return null;}
  }
  if (/\b(?:NEVER EVER|CRITICAL MUST ALWAYS|STRICTLY FORBIDDEN ALWAYS)\b/.test(line)) {
    return line
      .replaceAll('NEVER EVER', 'Never')
      .replaceAll('CRITICAL MUST ALWAYS', 'Always')
      .replaceAll('STRICTLY FORBIDDEN ALWAYS', 'Never');
  }
  return line;
}

export async function runPromptAudit(
  repoPath: string,
  options: PromptAuditOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<PromptAuditReport> {
  const lang = options.lang ?? 'en';
  const ctx = new RepoContext(repoPath);

  const directCandidates = ctx.findFiles(isPromptCandidate);
  const sourceCandidates = ctx.sourceFiles
    .filter((f) => !directCandidates.includes(f) && isSourcePromptFile(ctx, f))
    .slice(0, 15);
  const filesScanned = [...directCandidates, ...sourceCandidates].slice(0, 40);

  const issues: Array<PromptAuditIssue> = [];
  const diffs: Array<PromptAuditDiff> = [];
  let totalBytes = 0;

  const normalizedLinesSeen = new Map<string, string>();

  for (const file of filesScanned) {
    const text = ctx.readText(file);
    if (!text) {continue;}
    const bytes = Buffer.byteLength(text, 'utf8');
    totalBytes += bytes;
    const lines = text.split(/\r?\n/);

    // 1. Legacy CoT override check
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const hit = LEGACY_COT_PATTERNS.find((p) => p.rx.test(line));
      if (hit) {
        issues.push({
          id: 'prompt.legacy-cot',
          severity: 'medium',
          file,
          line: i + 1,
          message: {
            en: `Legacy Chain-of-Thought directive ("${hit.label}") conflicts with native reasoning in Claude 5.5, GPT-6.1/Codex, and Gemini 4.`,
            pl: `Przestarzała dyrektywa Chain-of-Thought („${hit.label}”) koliduje z natywnym rozumowaniem w Claude 5.5, GPT-6.1/Codex i Gemini 4.`,
          },
          suggestion: {
            en: 'Remove explicit CoT / scratchpad wording and control reasoning depth via model effort/thinking config instead.',
            pl: 'Usuń jawne polecenia CoT / scratchpad i steruj głębokością rozumowania konfiguracją effort/thinking modelu.',
          },
          before: line.trim(),
          after: '(remove line)',
        });
        break;
      }
    }

    // 2. Aspirational filler check
    const fillerLines: Array<{ line: number; label: string; text: string }> = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      const hit = ASPIRATIONAL_FILLER.find((p) => p.rx.test(line));
      if (hit) {fillerLines.push({ line: i + 1, label: hit.label, text: line.trim() });}
    }
    if (fillerLines.length > 0) {
      const first = fillerLines[0];
      issues.push({
        id: 'prompt.aspirational-filler',
        severity: fillerLines.length >= 2 ? 'medium' : 'low',
        file,
        line: first?.line,
        message: {
          en: `Generic aspirational filler (${fillerLines.map((f) => f.label).slice(0, 3).join(', ')}) burns always-on tokens without changing model behavior.`,
          pl: `Ogólnikowe frazesy (${fillerLines.map((f) => f.label).slice(0, 3).join(', ')}) spalają tokeny w każdej sesji bez wpływu na zachowanie modelu.`,
        },
        suggestion: {
          en: 'Replace generic slogans with exact commands, file paths, or enforceable invariants.',
          pl: 'Zastąp ogólnikowe hasła dokładnymi komendami, ścieżkami plików lub egzekwowalnymi niezmiennikami.',
        },
        before: first?.text,
        after: '(delete generic line; keep concrete commands/invariants)',
      });
    }

    // 3. ALL-CAPS shouting & contradictions
    const shoutingLines = lines
      .map((l, idx) => ({ line: idx + 1, text: l }))
      .filter((l) => /\b[A-Z]{4,}\s+[A-Z]{4,}\b/.test(l.text) && !/^#+\s|```|https?:|SELECT |CREATE |ALTER |DROP |INSERT |UPDATE |DELETE /.test(l.text.trim()));
    if (shoutingLines.length >= 3) {
      issues.push({
        id: 'prompt.shouting',
        severity: 'low',
        file,
        line: shoutingLines[0]?.line,
        message: {
          en: `${shoutingLines.length} lines use ALL-CAPS emphasis — modern frontier models over-trigger on shouting and lose nuance.`,
          pl: `${shoutingLines.length} linii używa WIELKICH LITER — współczesne modele nadreagują na krzyk i tracą precyzję.`,
        },
        suggestion: {
          en: 'Rewrite imperative rules in calm, direct prose with exact scope conditions.',
          pl: 'Zapisz reguły spokojnym, bezpośrednim językiem z dokładnym warunkiem zastosowania.',
        },
      });
    }

    const hasAlwaysTest = /\balways (?:write|add|update) tests\b/i.test(text);
    const hasNeverTest = /\bnever (?:edit|modify|touch) tests\b/i.test(text);
    if (hasAlwaysTest && hasNeverTest) {
      issues.push({
        id: 'prompt.contradiction',
        severity: 'high',
        file,
        message: {
          en: 'Contradictory test instructions found in the same file (both requiring and forbidding test edits).',
          pl: 'Wykryto sprzeczne instrukcje dotyczące testów w tym samym pliku (jednocześnie nakaz i zakaz edycji testów).',
        },
        suggestion: {
          en: 'Distinguish adding new regression tests from modifying protected oracle assertions.',
          pl: 'Rozdziel dopisywanie nowych testów regresyjnych od zakazu osłabiania istniejących asercji wyroczni.',
        },
      });
    }

    // 4. Raw JSON begging vs structured outputs
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? '';
      if (RAW_JSON_BEGGING.test(line)) {
        issues.push({
          id: 'prompt.raw-json-begging',
          severity: 'medium',
          file,
          line: i + 1,
          message: {
            en: 'Prose begs for "valid JSON only / no markdown fences" instead of enforcing a structured output schema.',
            pl: 'Prompt prosi tekstem o „tylko poprawny JSON / bez bloków markdown” zamiast wymuszać schemat odpowiedzi.',
          },
          suggestion: {
            en: 'Use native structured outputs (`output_format` / `response_format: json_schema` / Gemini `responseSchema`) or tool calling.',
            pl: 'Użyj natywnych ustrukturyzowanych wyjść (`output_format` / `response_format: json_schema` / Gemini `responseSchema`) lub tool calling.',
          },
          before: line.trim(),
        });
        break;
      }
    }

    // 5. Context bloat / platform byte caps
    const isRootBrief = /^(AGENTS|CLAUDE|GEMINI)\.md$/.test(file);
    const isAgyRule = file === 'GEMINI.md' || /^\.agents\/rules\/.+\.md$/.test(file);
    if ((isAgyRule && bytes > 24 * 1024) || (isRootBrief && (lines.length > 150 || bytes > 32 * 1024))) {
      issues.push({
        id: 'prompt.context-bloat',
        severity: bytes > 24 * 1024 || lines.length > 300 ? 'high' : 'medium',
        file,
        message: {
          en: `${file} is ${lines.length} lines (${(bytes / 1024).toFixed(1)} KiB) — degrades instruction adherence and risks truncation (24 KiB in Antigravity, 32 KiB in Codex).`,
          pl: `${file} ma ${lines.length} linii (${(bytes / 1024).toFixed(1)} KiB) — pogarsza przestrzeganie instrukcji i grozi ucięciem (24 KiB w Antigravity, 32 KiB w Codexie).`,
        },
        suggestion: {
          en: 'Keep root briefs <= 150 lines; move deep module procedures into on-demand SKILL.md files or path-scoped rules.',
          pl: 'Utrzymuj główny plik <= 150 linii; przenieś szczegółowe procedury do ładowanych na żądanie SKILL.md lub reguł ścieżkowych.',
        },
      });
    }

    // 6. Duplicated rules across files
    let dupCount = 0;
    for (const rawLine of lines) {
      const norm = rawLine.trim().replaceAll(/\s+/g, ' ');
      if (norm.length < 48 || norm.startsWith('#') || norm.startsWith('```') || norm.startsWith('|')) {continue;}
      const prev = normalizedLinesSeen.get(norm);
      if (prev && prev !== file) {
        dupCount++;
      } else if (!prev) {
        normalizedLinesSeen.set(norm, file);
      }
    }
    if (dupCount >= 3) {
      issues.push({
        id: 'prompt.duplicated-rules',
        severity: 'medium',
        file,
        message: {
          en: `${file} repeats ${dupCount} long rule lines already defined in another instruction file.`,
          pl: `${file} powtarza ${dupCount} długich reguł zdefiniowanych już w innym pliku instrukcji.`,
        },
        suggestion: {
          en: 'Keep shared rules once in AGENTS.md and reference it from thin tool adapters (CLAUDE.md `@AGENTS.md`, short GEMINI.md).',
          pl: 'Trzymaj wspólne reguły raz w AGENTS.md i odwołuj się do niego z cienkich adapterów (CLAUDE.md `@AGENTS.md`, krótki GEMINI.md).',
        },
      });
    }

    // 7. Untrusted interpolation in prompt code
    if (/\.(?:ts|tsx|js|jsx|mjs|py)$/.test(file)) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] ?? '';
        if (UNTRUSTED_INTERPOLATION.test(line) && !/<user|<input|xml|escape|sanitize/i.test(line)) {
          issues.push({
            id: 'prompt.untrusted-interpolation',
            severity: 'high',
            file,
            line: i + 1,
            message: {
              en: 'Untrusted user input interpolated directly into a prompt template without structural delimiters.',
              pl: 'Niezaufane dane użytkownika są wstrzykiwane wprost do szablonu promptu bez delimiterów strukturalnych.',
            },
            suggestion: {
              en: 'Separate system instructions from untrusted data via message roles or explicit XML boundary tags (`<user_input>...</user_input>`).',
              pl: 'Oddziel instrukcje systemowe od niezaufanych danych rolami wiadomości lub jawnymi tagami XML (`<user_input>...</user_input>`).',
            },
            before: line.trim(),
          });
          break;
        }
      }
    }

    // 8. Vague SKILL.md trigger descriptions
    if (/(^|\/)SKILL\.md$/.test(file)) {
      const desc = /^---[\s\S]*?^description:\s*(.+)$/m.exec(text)?.[1]?.trim() ?? '';
      if (desc.length < 25) {
        issues.push({
          id: 'prompt.vague-skill-description',
          severity: 'medium',
          file,
          message: {
            en: desc.length === 0
              ? 'SKILL.md is missing frontmatter `description:` — Claude Code, Codex, and Antigravity cannot route to it reliably.'
              : `SKILL.md description is too short (${desc.length} chars) to trigger progressive disclosure reliably.`,
            pl: desc.length === 0
              ? 'SKILL.md nie ma pola `description:` we frontmatterze — Claude Code, Codex i Antigravity nie będą go pewnie aktywować.'
              : `Opis w SKILL.md jest zbyt krótki (${desc.length} znaków), by pewnie uruchamiać ładowanie kontekstu na żądanie.`,
          },
          suggestion: {
            en: 'Write a concrete 1–2 sentence `description:` naming exact trigger phrases, file types, and when NOT to use the skill.',
            pl: 'Napisz konkretny opis `description:` (1–2 zdania) z dokładnymi frazami wyzwalającymi, typami plików i wykluczeniami.',
          },
        });
      }
    }

    // 9. Cache-busting volatile tokens in top 25 lines of prompt/brief
    const head = lines.slice(0, 25);
    for (let i = 0; i < head.length; i++) {
      const line = head[i] ?? '';
      if (VOLATILE_PREFIX.test(line)) {
        issues.push({
          id: 'prompt.cache-busting-prefix',
          severity: 'high',
          file,
          line: i + 1,
          message: {
            en: 'Volatile runtime value (timestamp/UUID/random) placed in the prompt prefix — invalidates prompt cache on every call.',
            pl: 'Zmienna wartość runtime (znacznik czasu/UUID/losowa) w prefiksie promptu — unieważnia cache promptu przy każdym wywołaniu.',
          },
          suggestion: {
            en: 'Move dynamic timestamps, user IDs, and per-request context to the end of the prompt (user message) so the static prefix caches cleanly.',
            pl: 'Przenieś dynamiczne znaczniki czasu, ID użytkownika i dane per-żądanie na koniec promptu (wiadomość user), aby statyczny prefiks trafiał w cache.',
          },
          before: line.trim(),
        });
        break;
      }
    }

    // Safe unified diff preview (never modifies disk)
    if (options.diff !== false && /\.(?:md|mdc|txt)$/.test(file)) {
      const cleanedLines = lines
        .map((l) => cleanLineForDiff(l))
        .filter((l): l is string => l !== null);
      const afterText = cleanedLines.join('\n');
      const diff = buildUnifiedDiff(file, text, afterText);
      if (diff) {diffs.push(diff);}
    }
  }

  // 10. Missing verification oracle in root brief
  if (ctx.brief.files.length > 0 && ctx.verify.documented.length === 0) {
    issues.push({
      id: 'prompt.missing-verification-oracle',
      severity: 'high',
      file: ctx.brief.primary,
      message: {
        en: `${ctx.brief.primary} quotes no concrete verification command (test, lint, or typecheck) as a stop condition.`,
        pl: `${ctx.brief.primary} nie podaje konkretnej komendy weryfikacji (test, lint lub typecheck) jako warunku stopu.`,
      },
      suggestion: {
        en: 'Add a short `## Verification Commands` block with exact backticked verify commands the agent must run before finishing.',
        pl: 'Dodaj krótką sekcję `## Verification Commands` z dokładnymi komendami w backtickach, które agent musi uruchomić przed zakończeniem.',
      },
    });
  }

  const penalty = issues.reduce((sum, item) => sum + (item.severity === 'high' ? 14 : item.severity === 'medium' ? 8 : 4), 0);
  const score = filesScanned.length === 0 ? 40 : Math.max(0, Math.min(100, 100 - penalty));

  let deepReview: DeepReviewResult | undefined;
  if (options.deep) {
    const excerpts = filesScanned
      .slice(0, 6)
      .map((f) => `### ${f}\n\`\`\`\n${(ctx.readText(f) ?? '').slice(0, 3000)}\n\`\`\``)
      .join('\n\n');
    const deepPrompt = `Audit these prompts and agent instruction files for clarity, contradictions, cache friendliness, and cross-model compatibility (Claude 5.5, GPT-6.1/Codex, Gemini 4/Antigravity).
Return STRICT JSON: {"summary":"...","findings":[{"area":"instructions","severity":"high|medium|low","title":"...","detail":"...","suggestion":"..."}]}.
${excerpts}`;
    deepReview = await invokeDeepReviewPrompt(deepPrompt, filesScanned.slice(0, 6), lang, env, options.provider ?? 'auto');
  }

  return {
    command: 'prompt-audit',
    schemaVersion: '1.0.0',
    toolVersion: TOOL_VERSION,
    auditedAt: new Date().toISOString(),
    repoPath: ctx.root,
    repoName: ctx.repoName,
    lang,
    score,
    filesScanned,
    totalPromptTokensEst: Math.ceil(totalBytes / 4),
    issues,
    diffs,
    deepReview,
    crossHarnessNote: {
      en: 'Cross-harness equivalent of Claude Code `/claude-api prompt-audit` — works across Claude Code, Codex, Antigravity (agy), and Cursor without mutating files.',
      pl: 'Wieloagentowy odpowiednik `/claude-api prompt-audit` z Claude Code — działa w Claude Code, Codex, Antigravity (agy) i Cursorze bez modyfikowania plików.',
    },
  };
}
