import type { ExtractedPromptEvalCommand, Lang, OutputFormat, PromptEvalBridgeNotice } from './types.js';

const SUBCOMMAND_MAP: Record<ExtractedPromptEvalCommand, string> = {
  'prompt-audit': 'audit --diff',
  'cost-optimize': 'cost',
  'latency-optimize': 'latency',
  'build-eval': 'build-eval --write',
  'hillclimb': 'hillclimb',
};

export function mapToPromptEvalSubcommand(command: ExtractedPromptEvalCommand): string {
  return SUBCOMMAND_MAP[command];
}

export function buildPromptEvalNotice(
  command: ExtractedPromptEvalCommand,
  lang: Lang,
  targetPath = '.',
): PromptEvalBridgeNotice {
  const mapped = mapToPromptEvalSubcommand(command);
  const pathArg = targetPath && targetPath !== '.' ? ` ${targetPath}` : '';
  const langArg = lang === 'pl' ? ' --lang pl' : '';
  const equivalentCommand = `npx prompt-eval ${mapped}${pathArg}${langArg}`;
  return {
    movedToPackage: '@wondelai/prompt-eval',
    unscopedPackage: 'prompt-eval',
    legacyCommand: command,
    equivalentCommand,
    docsUrl: `https://developertoolkit.ai/${lang}/prompt-eval/`,
    reason:
      lang === 'pl'
        ? `Komenda '${command}' została wydzielona do osobnego pakietu @wondelai/prompt-eval (prompty aplikacji LLM, koszty API, TTFT/p95, ewaluacje 70/30 i hillclimb). harness-audit skupia się na audycie harnessa repozytorium dla agentów kodujących (6 Stacji Fabryki).`
        : `'${command}' moved to the dedicated @wondelai/prompt-eval package (application LLM prompts, API cost/latency, 70/30 evals & hillclimbing). harness-audit stays focused on repository coding-agent harness hygiene (6 Factory Stations).`,
  };
}

export function renderPromptEvalNotice(
  notice: PromptEvalBridgeNotice,
  format: OutputFormat,
  lang: Lang,
): string {
  if (format === 'json') {
    return `${JSON.stringify(notice, null, 2)}\n`;
  }
  const heading =
    lang === 'pl'
      ? `[@wondelai/harness-audit → @wondelai/prompt-eval]`
      : `[@wondelai/harness-audit -> @wondelai/prompt-eval]`;
  const runLabel = lang === 'pl' ? 'Uruchom zamiast tego:' : 'Run instead:';
  const docsLabel = lang === 'pl' ? 'Studio i dokumentacja:' : 'Studio & docs:';

  if (format === 'md') {
    return [
      `## ${heading}`,
      '',
      notice.reason,
      '',
      '```bash',
      notice.equivalentCommand,
      '```',
      '',
      `${docsLabel} ${notice.docsUrl}`,
      '',
    ].join('\n');
  }

  return `${heading}\n${notice.reason}\n\n  ${runLabel}\n    ${notice.equivalentCommand}\n\n  ${docsLabel} ${notice.docsUrl}\n`;
}
