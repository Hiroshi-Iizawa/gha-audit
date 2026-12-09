import type { AuditReport, Finding, Severity } from './types.js';

const SEVERITY_ORDER: Record<Severity, number> = {
  high: 0,
  medium: 1,
  low: 2,
  info: 3,
};

const SEVERITY_BADGE: Record<Severity, string> = {
  high: 'HIGH',
  medium: 'MED',
  low: 'LOW',
  info: 'INFO',
};

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const diff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (diff !== 0) return diff;
    return (b.estimatedMonthlyMinutesSaved ?? 0) - (a.estimatedMonthlyMinutesSaved ?? 0);
  });
}

export function formatMarkdown(report: AuditReport): string {
  const lines: string[] = [];
  const sorted = sortFindings(report.findings);

  lines.push('# GitHub Actions CI/CD Audit Report');
  lines.push('');
  lines.push(`- **Repository**: \`${report.repo}\`${report.anonymized ? ' (anonymized)' : ''}`);
  lines.push(`- **Generated**: ${report.generatedAt}`);
  if (report.liveSummary) {
    const ls = report.liveSummary;
    lines.push(
      `- **Sampled**: ${ls.runsAnalyzed} runs / ${ls.jobsAnalyzed} jobs (window: ${ls.lookbackDays}d, ${ls.totalMinutesSampled} min sampled)`
    );
    lines.push(
      `- **Estimated Monthly CI Volume**: **~${ls.estimatedMonthlyMinutes.toLocaleString('en-US')} min/mo** (~$${ls.estimatedMonthlyUsd.toLocaleString('en-US')}/mo @ $${ls.ratePerMinuteUsd}/min)`
    );
    lines.push(
      `- **Reliability**: ${ls.flakyJobCount} flaky job(s), ${ls.runnerLostCount} runner-lost / Spot interruption(s)`
    );
  }
  if (report.totalEstimatedMonthlyMinutesSaved > 0) {
    lines.push(
      `- **Estimated Recoverable Savings**: **~${report.totalEstimatedMonthlyMinutesSaved.toLocaleString('en-US')} min/mo** (~$${report.totalEstimatedMonthlyUsdSaved.toLocaleString('en-US')}/mo)`
    );
  }
  lines.push('');

  if (report.liveSummary && report.liveSummary.topJobs.length > 0) {
    lines.push('## Top Bottleneck Jobs');
    lines.push('');
    lines.push('| Job | Workflow | Runs | Avg | p95 | Total | Share |');
    lines.push('|---|---|---:|---:|---:|---:|---:|');
    for (const j of report.liveSummary.topJobs.slice(0, 8)) {
      lines.push(
        `| ${j.name} | ${j.workflow} | ${j.runs} | ${j.avgMinutes}m | ${j.p95Minutes}m | ${j.totalMinutes}m | ${j.sharePercent}% |`
      );
    }
    lines.push('');
  }

  if (report.liveSummary && report.liveSummary.topSteps.length > 0) {
    lines.push('## Slowest Steps');
    lines.push('');
    lines.push('| Step | Job | Runs | Avg | Total |');
    lines.push('|---|---|---:|---:|---:|');
    for (const s of report.liveSummary.topSteps.slice(0, 8)) {
      lines.push(`| ${s.stepName} | ${s.jobName} | ${s.runs} | ${s.avgMinutes}m | ${s.totalMinutes}m |`);
    }
    lines.push('');
  }

  lines.push(`## Findings (${sorted.length})`);
  lines.push('');
  if (sorted.length === 0) {
    lines.push('No major CI/CD issues detected.');
  } else {
    for (const f of sorted) {
      lines.push(`### [${SEVERITY_BADGE[f.severity]}] ${f.title}`);
      lines.push(`- **Target**: \`${f.target}\``);
      lines.push(`- **Detail**: ${f.detail}`);
      lines.push(`- **Recommendation**: ${f.recommendation}`);
      if (f.estimatedMonthlyMinutesSaved) {
        lines.push(
          `- **Est. Monthly Savings**: ~${f.estimatedMonthlyMinutesSaved} min/mo (~$${f.estimatedMonthlyUsdSaved ?? 0}/mo)`
        );
      }
      lines.push('');
    }
  }

  lines.push('---');
  lines.push('*Generated locally by `gha-audit` (100% ReadOnly, zero external telemetry).*');
  return lines.join('\n');
}

export function formatTerminal(report: AuditReport): string {
  const lines: string[] = [];
  const sorted = sortFindings(report.findings);

  lines.push('================================================================');
  lines.push('  gha-audit — GitHub Actions CI/CD Audit (100% ReadOnly · Local)');
  lines.push('================================================================');
  lines.push(`Repo    : ${report.repo}${report.anonymized ? ' (anonymized)' : ''}`);
  if (report.liveSummary) {
    const ls = report.liveSummary;
    lines.push(
      `Sampled : ${ls.runsAnalyzed} runs / ${ls.jobsAnalyzed} jobs (${ls.totalMinutesSampled}m sampled)`
    );
    lines.push(
      `Volume  : ~${ls.estimatedMonthlyMinutes.toLocaleString('en-US')} min/mo (~$${ls.estimatedMonthlyUsd}/mo @ $${ls.ratePerMinuteUsd}/min)`
    );
    lines.push(
      `Flakes  : ${ls.flakyJobCount} flaky job(s), ${ls.runnerLostCount} runner-lost / Spot interruption(s)`
    );
  }
  if (report.totalEstimatedMonthlyMinutesSaved > 0) {
    lines.push(
      `Savings : ~${report.totalEstimatedMonthlyMinutesSaved.toLocaleString('en-US')} min/mo (~$${report.totalEstimatedMonthlyUsdSaved}/mo)`
    );
  }
  lines.push('');

  if (report.liveSummary && report.liveSummary.topJobs.length > 0) {
    lines.push('Top Bottleneck Jobs:');
    for (const j of report.liveSummary.topJobs.slice(0, 6)) {
      lines.push(
        `  - ${j.name.slice(0, 38).padEnd(38)} avg=${String(j.avgMinutes + 'm').padStart(6)}  p95=${String(j.p95Minutes + 'm').padStart(6)}  share=${String(j.sharePercent + '%').padStart(5)}`
      );
    }
    lines.push('');
  }

  lines.push(`Findings (${sorted.length}):`);
  if (sorted.length === 0) {
    lines.push('  No major findings detected.');
  } else {
    for (const f of sorted) {
      const est = f.estimatedMonthlyMinutesSaved
        ? ` [Est: ~${f.estimatedMonthlyMinutesSaved}m/mo / ~$${f.estimatedMonthlyUsdSaved ?? 0}/mo]`
        : '';
      lines.push(`  [${SEVERITY_BADGE[f.severity].padEnd(4)}] (${f.audit}) ${f.title}${est}`);
      lines.push(`         Target: ${f.target}`);
      lines.push(`         Action: ${f.recommendation}`);
    }
  }

  const skippedOrErr = report.results.filter((r) => r.status !== 'ok');
  if (skippedOrErr.length > 0) {
    lines.push('');
    lines.push('Skipped / Errored Audits:');
    for (const r of skippedOrErr) {
      lines.push(`  - ${r.audit} (${r.status}): ${r.message ?? 'unknown'}`);
    }
  }

  lines.push('================================================================');
  return lines.join('\n');
}

export function formatJson(report: AuditReport): string {
  return JSON.stringify(report, null, 2);
}
