import { anonymizeReport } from './anonymize.js';
import { runLiveActionsAudit } from './auditors/live-actions.js';
import { runStaticEslintAudit } from './auditors/static-eslint.js';
import { collectPrTargetBranches, runStaticWorkflowsAudit } from './auditors/static-workflows.js';
import { sortFindings } from './formatters.js';
import {
  detectRepoFromGit,
  fetchRequiredStatusCheckContexts,
  resolveGitHubToken,
} from './github-client.js';
import type { AuditId, AuditModuleResult, AuditOptions, AuditReport, LiveSummary } from './types.js';
import { ALL_AUDITS } from './types.js';

export async function runAudit(options: AuditOptions): Promise<AuditReport> {
  const selected = new Set<AuditId>(
    options.only && options.only.length > 0 ? options.only : [...ALL_AUDITS]
  );
  const repo = options.repo ?? detectRepoFromGit(options.cwd) ?? 'unknown/repo';
  const results: AuditModuleResult[] = [];
  let liveSummary: LiveSummary | undefined;

  const wantsLive = !options.offline && (selected.has('bottlenecks') || selected.has('flakes'));
  const wantsRequiredChecks = !options.offline && selected.has('workflows') && repo !== 'unknown/repo';
  const token = wantsLive || wantsRequiredChecks ? resolveGitHubToken() : undefined;

  const staticTasks: Array<Promise<AuditModuleResult>> = [];
  if (selected.has('workflows')) {
    staticTasks.push(
      (async () => {
        const requiredCheckContexts =
          wantsRequiredChecks && token
            ? await fetchRequiredStatusCheckContexts(
                repo,
                token,
                collectPrTargetBranches(options.cwd)
              )
            : undefined;
        return runStaticWorkflowsAudit(options.cwd, { requiredCheckContexts });
      })()
    );
  }
  if (selected.has('eslint')) staticTasks.push(runStaticEslintAudit(options.cwd));

  const livePromise =
    wantsLive && token && repo !== 'unknown/repo'
      ? runLiveActionsAudit({
          repo,
          token,
          days: options.days ?? 7,
          maxRuns: options.maxRuns ?? 60,
          ratePerMin: options.ratePerMin ?? 0.008,
        })
      : null;

  const staticResults = await Promise.all(staticTasks);
  results.push(...staticResults);

  if (livePromise) {
    const live = await livePromise;
    if (selected.has('bottlenecks')) results.push(live.bottlenecksResult);
    if (selected.has('flakes')) results.push(live.flakesResult);
    liveSummary = live.liveSummary;
  } else if (selected.has('bottlenecks') || selected.has('flakes')) {
    const reason = options.offline
      ? 'Skipped (--offline mode)'
      : !token
        ? 'No GITHUB_TOKEN or `gh auth token` available'
        : 'Could not detect GitHub owner/repo (pass --repo owner/name)';
    if (selected.has('bottlenecks')) {
      results.push({ audit: 'bottlenecks', status: 'skipped', message: reason, findings: [], durationMs: 0 });
    }
    if (selected.has('flakes')) {
      results.push({ audit: 'flakes', status: 'skipped', message: reason, findings: [], durationMs: 0 });
    }
  }

  const findings = sortFindings(results.flatMap((r) => r.findings));
  const totalMin = findings.reduce((s, f) => s + (f.estimatedMonthlyMinutesSaved ?? 0), 0);
  const totalUsd = findings.reduce((s, f) => s + (f.estimatedMonthlyUsdSaved ?? 0), 0);

  const report: AuditReport = {
    generatedAt: new Date().toISOString(),
    repo,
    cwd: options.cwd,
    anonymized: false,
    liveSummary,
    results,
    findings,
    totalEstimatedMonthlyMinutesSaved: totalMin,
    totalEstimatedMonthlyUsdSaved: totalUsd,
  };

  return options.anonymize ? anonymizeReport(report) : report;
}
