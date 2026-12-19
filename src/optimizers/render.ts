import { t } from '../i18n.js';
import type {
  BuildEvalReport,
  CostOptimizeReport,
  HillclimbReport,
  Lang,
  LatencyOptimizeReport,
  OptimizerReport,
  OutputFormat,
  PromptAuditReport,
} from '../types.js';

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function renderPromptAuditText(r: PromptAuditReport, lang: Lang, markdown: boolean): string {
  const lines: Array<string> = [];
  if (markdown) {
    lines.push(`# Prompt Audit — ${r.repoName}`, '', `- **Score:** ${r.score}/100`, `- **Files scanned:** ${r.filesScanned.length} (~${r.totalPromptTokensEst} tokens)`, `- **Cross-harness:** ${t(r.crossHarnessNote, lang)}`, '');
  } else {
    lines.push(`━━━ PROMPT AUDIT · ${r.repoName} ━━━━━━━━━━━━━━━━━━━━━━━━━━━━`, `Score: ${r.score}/100 · Files scanned: ${r.filesScanned.length} (~${r.totalPromptTokensEst} tokens)`, t(r.crossHarnessNote, lang), '');
  }

  if (r.issues.length === 0) {
    lines.push(lang === 'pl' ? 'Brak wykrytych antywzorców promptów.' : 'No prompt anti-patterns detected.');
  } else {
    for (const issue of r.issues) {
      const loc = issue.line ? `${issue.file}:${issue.line}` : issue.file;
      lines.push(
        markdown
          ? `- **[${issue.severity.toUpperCase()}] \`${issue.id}\`** (\`${loc}\`): ${t(issue.message, lang)}\n  - Fix: ${t(issue.suggestion, lang)}`
          : `  [${issue.severity.toUpperCase()}] ${issue.id} (${loc})\n    ↳ ${t(issue.message, lang)}\n    Fix: ${t(issue.suggestion, lang)}`,
      );
    }
  }

  if (r.diffs.length > 0) {
    lines.push('', markdown ? '## Safe Unified Diff Previews (read-only)' : 'Safe Unified Diff Previews (read-only — no files modified):');
    for (const d of r.diffs) {
      lines.push(markdown ? `\n\`\`\`diff\n${d.unified}\n\`\`\`` : `\n${d.unified}`);
    }
  }

  if (r.deepReview) {
    lines.push('', `Deep review (${r.deepReview.provider}): ${r.deepReview.error ?? r.deepReview.summary}`);
  }
  lines.push('');
  return lines.join('\n');
}

function renderCostOptimizeText(r: CostOptimizeReport, lang: Lang, markdown: boolean): string {
  const lines: Array<string> = [];
  if (markdown) {
    lines.push(
      `# Cost Optimization — ${r.repoName}`,
      '',
      `- **Score:** ${r.score}/100`,
      `- **Always-on instruction load:** ~${r.alwaysOnTokensEst} tokens (${(r.alwaysOnBytes / 1024).toFixed(1)} KiB across ${r.alwaysOnFiles.length} file(s))`,
      `- **Detected LLM SDKs:** ${r.detectedSdkProviders.join(', ') || 'none'}`,
      `- **Playbook:** ${t(r.modelRoutingPlaybook, lang)}`,
      '',
    );
  } else {
    lines.push(
      `━━━ COST OPTIMIZE · ${r.repoName} ━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `Score: ${r.score}/100 · Always-on: ~${r.alwaysOnTokensEst} tokens (${(r.alwaysOnBytes / 1024).toFixed(1)} KiB)`,
      `SDKs: ${r.detectedSdkProviders.join(', ') || 'none'}`,
      t(r.modelRoutingPlaybook, lang),
      '',
    );
  }

  for (const lever of r.levers) {
    lines.push(
      markdown
        ? `### ${lever.rank}. ${t(lever.title, lang)} (${lever.impact.toUpperCase()} · ${lever.estimatedSavings})\n- Evidence: ${lever.evidence.join(' | ')}\n- Action: ${t(lever.action, lang)}\n- Harnesses: ${lever.harnessSupport.join(', ')}\n`
        : `  ${lever.rank}. [${lever.impact.toUpperCase()}] ${t(lever.title, lang)} (${lever.estimatedSavings})\n     ↳ ${lever.evidence.join(' | ')}\n     Action: ${t(lever.action, lang)}\n     Works on: ${lever.harnessSupport.join(', ')}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function renderLatencyOptimizeText(r: LatencyOptimizeReport, lang: Lang, markdown: boolean): string {
  const lines: Array<string> = [];
  if (markdown) {
    lines.push(
      `# Latency Optimization — ${r.repoName}`,
      '',
      `- **Score:** ${r.score}/100`,
      `- **Cold-start MCP launchers:** ${r.coldStartMcpServers.length}`,
      `- **Heavy hook commands:** ${r.stopHookCommands.length}`,
      `- **Sequential LLM await files:** ${r.sequentialAwaitFiles.length}`,
      '',
    );
  } else {
    lines.push(
      `━━━ LATENCY OPTIMIZE · ${r.repoName} ━━━━━━━━━━━━━━━━━━━━━━━━`,
      `Score: ${r.score}/100 · Cold-start MCP: ${r.coldStartMcpServers.length} · Heavy hooks: ${r.stopHookCommands.length} · Sequential awaits: ${r.sequentialAwaitFiles.length}`,
      '',
    );
  }

  for (const lever of r.levers) {
    lines.push(
      markdown
        ? `### ${lever.rank}. ${t(lever.title, lang)} (${lever.impact.toUpperCase()} · ${lever.estimatedSavings})\n- Evidence: ${lever.evidence.join(' | ')}\n- Action: ${t(lever.action, lang)}\n`
        : `  ${lever.rank}. [${lever.impact.toUpperCase()}] ${t(lever.title, lang)} (${lever.estimatedSavings})\n     ↳ ${lever.evidence.join(' | ')}\n     Action: ${t(lever.action, lang)}`,
    );
  }
  lines.push('');
  return lines.join('\n');
}

function renderBuildEvalText(r: BuildEvalReport, lang: Lang, markdown: boolean): string {
  const lines: Array<string> = [];
  const modeLabel = r.dryRun ? (lang === 'pl' ? 'podgląd (dry-run)' : 'dry-run preview') : (lang === 'pl' ? 'zapisano' : 'written');
  if (markdown) {
    lines.push(
      `# Build Eval Suite — ${r.repoName} (${modeLabel})`,
      '',
      `- **Split:** ${r.trainCount} train / ${r.testCount} held-out test (70/30)`,
      `- **Next command:** \`${r.nextCommand}\``,
      '',
    );
  } else {
    lines.push(
      `━━━ BUILD EVAL · ${r.repoName} (${modeLabel}) ━━━━━━━━━━━━━━━━`,
      `Split: ${r.trainCount} train / ${r.testCount} held-out test (70/30)`,
      '',
    );
  }
  for (const f of r.files) {
    lines.push(`  [${f.action.toUpperCase()}] ${f.path} — ${f.reason}`);
  }
  lines.push('', `Next: ${r.nextCommand}`, '');
  return lines.join('\n');
}

function renderHillclimbText(r: HillclimbReport, lang: Lang, markdown: boolean): string {
  const lines: Array<string> = [];
  if (markdown) {
    lines.push(
      `# Hillclimb Loop — ${r.repoName}`,
      '',
      `- **Eval ready:** ${r.evalReady ? 'yes' : 'no'} (${r.trainCount} train / ${r.testCount} test)`,
      `- **Baseline:** train ${r.baselineTrainScore ?? 0}% · held-out test ${r.baselineTestScore ?? 0}% (headroom: ${r.headroomPct}%)`,
      `- **Projected best:** train ${r.bestTrainScore ?? 0}% · held-out test ${r.bestTestScore ?? 0}%`,
      '',
    );
  } else {
    lines.push(
      `━━━ HILLCLIMB · ${r.repoName} ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`,
      `Eval ready: ${r.evalReady ? 'yes' : 'no'} (${r.trainCount} train / ${r.testCount} test) · Headroom: ${r.headroomPct}%`,
      `Baseline: train ${r.baselineTrainScore ?? 0}% | held-out test ${r.baselineTestScore ?? 0}% → Best: train ${r.bestTrainScore ?? 0}% | test ${r.bestTestScore ?? 0}%`,
      '',
    );
  }

  for (const w of r.warnings) {
    lines.push(`  ! ${t(w, lang)}`);
  }
  if (r.warnings.length > 0) {lines.push('');}

  for (const it of r.iterations) {
    const tag = it.accepted ? 'ACCEPT' : 'REJECT';
    lines.push(`  [${tag}] Step ${it.step}: ${it.label} (train ${it.trainScore}% / test ${it.testScore}%) — ${it.reason}`);
  }

  lines.push(
    '',
    markdown ? '## Cross-Harness Runbooks' : 'Cross-Harness Runbooks:',
    `  • Claude Code: ${r.harnessRunbooks.claudeCode}`,
    `  • Antigravity (agy): ${r.harnessRunbooks.antigravity}`,
    `  • Codex: ${r.harnessRunbooks.codex}`,
    '',
  );
  return lines.join('\n');
}

export function renderOptimizerReport(
  report: OptimizerReport,
  format: OutputFormat,
  lang: Lang = report.lang,
): string {
  if (format === 'json') {
    return `${JSON.stringify(report, null, 2)}\n`;
  }
  const markdown = format === 'md';
  let body: string;
  switch (report.command) {
    case 'prompt-audit':
      body = renderPromptAuditText(report, lang, markdown);
      break;
    case 'cost-optimize':
      body = renderCostOptimizeText(report, lang, markdown);
      break;
    case 'latency-optimize':
      body = renderLatencyOptimizeText(report, lang, markdown);
      break;
    case 'build-eval':
      body = renderBuildEvalText(report, lang, markdown);
      break;
    case 'hillclimb':
      body = renderHillclimbText(report, lang, markdown);
      break;
  }

  if (format === 'html') {
    return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>harness-audit ${escapeHtml(report.command)} — ${escapeHtml(report.repoName)}</title>
<style>
  body { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #fbfaf8; color: #17151a; max-width: 960px; margin: 2rem auto; padding: 0 1.25rem; line-height: 1.55; }
  pre { background: #ffffff; border: 1px solid #d9d4cb; border-radius: 6px; padding: 1.25rem; overflow-x: auto; white-space: pre-wrap; }
  header { border-bottom: 2px solid #ff4d00; padding-bottom: 0.75rem; margin-bottom: 1.25rem; }
  h1 { margin: 0; font-size: 1.15rem; letter-spacing: 0.04em; text-transform: uppercase; }
</style>
</head>
<body>
<header><h1>@wondelai/harness-audit · ${escapeHtml(report.command)} · ${escapeHtml(report.repoName)}</h1></header>
<pre>${escapeHtml(body)}</pre>
</body>
</html>
`;
  }

  return body;
}
