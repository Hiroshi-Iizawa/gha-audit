import { ghGetJson } from '../github-client.js';
import type { AuditModuleResult, Finding, JobStat, LiveSummary, StepStat } from '../types.js';

interface GhWorkflowRun {
  id: number;
  name?: string;
  workflow_id: number;
  head_sha: string;
  event: string;
  status: string;
  conclusion: string | null;
  run_attempt?: number;
  created_at: string;
  updated_at: string;
}

interface GhJobStep {
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}

interface GhJob {
  id: number;
  run_id: number;
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  steps?: GhJobStep[];
}

function durationMinutes(startIso: string | null, endIso: string | null): number {
  if (!startIso || !endIso) return 0;
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime();
  return ms > 0 ? ms / 60_000 : 0;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

export function isRunnerLostJob(job: Pick<GhJob, 'conclusion' | 'steps'>): boolean {
  if (job.conclusion !== 'failure' && job.conclusion !== 'cancelled') return false;
  const steps = job.steps ?? [];
  if (steps.length === 0) return job.conclusion === 'failure';
  // Classic Spot preemption / runner disappearance: a step started or never got a conclusion
  const hasFailedStep = steps.some((s) => s.conclusion === 'failure');
  const hasNullConclusionStep = steps.some((s) => s.conclusion === null);
  return job.conclusion === 'failure' && !hasFailedStep && hasNullConclusionStep;
}

export async function runLiveActionsAudit(params: {
  repo: string;
  token: string;
  days: number;
  maxRuns: number;
  ratePerMin: number;
}): Promise<{
  bottlenecksResult: AuditModuleResult;
  flakesResult: AuditModuleResult;
  liveSummary?: LiveSummary;
}> {
  const start = Date.now();
  const { repo, token, days, maxRuns, ratePerMin } = params;
  const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const createdFilter = `>=${cutoffDate.toISOString().slice(0, 10)}`;

  try {
    const perPage = Math.min(100, maxRuns);
    const runsRes = await ghGetJson<{ workflow_runs: GhWorkflowRun[] }>(
      `/repos/${repo}/actions/runs?status=completed&created=${encodeURIComponent(createdFilter)}&per_page=${perPage}`,
      token
    );
    const runs = (runsRes.workflow_runs ?? []).slice(0, maxRuns);

    // Fetch jobs for each run in bounded batches of 6 to stay well under rate limits
    const allJobs: Array<{ run: GhWorkflowRun; job: GhJob }> = [];
    const batchSize = 6;
    for (let i = 0; i < runs.length; i += batchSize) {
      const batch = runs.slice(i, i + batchSize);
      const jobLists = await Promise.all(
        batch.map(async (run) => {
          const res = await ghGetJson<{ jobs: GhJob[] }>(
            `/repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`,
            token
          );
          return (res.jobs ?? []).map((job) => ({ run, job }));
        })
      );
      for (const list of jobLists) allJobs.push(...list);
    }

    // Aggregate job durations & step durations
    const jobMap = new Map<
      string,
      { name: string; workflow: string; durations: number[]; failures: number }
    >();
    const stepMap = new Map<string, { stepName: string; jobName: string; durations: number[] }>();
    // Track outcomes by (workflow_id, head_sha, job.name) to detect flakes
    const shaOutcomes = new Map<
      string,
      { name: string; workflow: string; conclusions: Set<string>; failedMinutes: number }
    >();

    let totalMinutesSampled = 0;
    let runnerLostCount = 0;
    let runnerLostMinutes = 0;
    const runnerLostJobs: string[] = [];

    for (const { run, job } of allJobs) {
      const mins = durationMinutes(job.started_at, job.completed_at);
      totalMinutesSampled += mins;

      const wfName = run.name ?? `workflow-${run.workflow_id}`;
      const jobKey = `${wfName}::${job.name}`;
      const jEntry = jobMap.get(jobKey) ?? {
        name: job.name,
        workflow: wfName,
        durations: [],
        failures: 0,
      };
      jEntry.durations.push(mins);
      if (job.conclusion === 'failure') jEntry.failures += 1;
      jobMap.set(jobKey, jEntry);

      // Step stats
      for (const st of job.steps ?? []) {
        const sMins = durationMinutes(st.started_at, st.completed_at);
        if (sMins <= 0.05) continue;
        const sKey = `${job.name}::${st.name}`;
        const sEntry = stepMap.get(sKey) ?? {
          stepName: st.name,
          jobName: job.name,
          durations: [],
        };
        sEntry.durations.push(sMins);
        stepMap.set(sKey, sEntry);
      }

      // Flake tracking
      if (job.conclusion === 'success' || job.conclusion === 'failure') {
        const fKey = `${run.workflow_id}::${run.head_sha}::${job.name}`;
        const fEntry = shaOutcomes.get(fKey) ?? {
          name: job.name,
          workflow: wfName,
          conclusions: new Set<string>(),
          failedMinutes: 0,
        };
        fEntry.conclusions.add(job.conclusion);
        if (job.conclusion === 'failure') fEntry.failedMinutes += mins;
        shaOutcomes.set(fKey, fEntry);
      }

      // Runner lost / Spot preemption detection
      if (isRunnerLostJob(job)) {
        runnerLostCount += 1;
        runnerLostMinutes += mins;
        if (runnerLostJobs.length < 6) {
          runnerLostJobs.push(`${job.name} (run ${run.id})`);
        }
      }
    }

    // Estimate monthly scale factor from sampled time span
    const timestamps = runs.map((r) => new Date(r.created_at).getTime()).filter(Number.isFinite);
    const spanDays =
      timestamps.length >= 2
        ? Math.max(0.25, (Math.max(...timestamps) - Math.min(...timestamps)) / 86_400_000)
        : days;
    const monthlyFactor = 30 / spanDays;

    const topJobs: JobStat[] = [...jobMap.values()]
      .map((j) => {
        const total = j.durations.reduce((a, b) => a + b, 0);
        return {
          name: j.name,
          workflow: j.workflow,
          runs: j.durations.length,
          failures: j.failures,
          totalMinutes: Number(total.toFixed(1)),
          avgMinutes: Number((total / Math.max(j.durations.length, 1)).toFixed(2)),
          p95Minutes: Number(percentile(j.durations, 0.95).toFixed(2)),
          sharePercent:
            totalMinutesSampled > 0 ? Number(((total / totalMinutesSampled) * 100).toFixed(1)) : 0,
        };
      })
      .sort((a, b) => b.totalMinutes - a.totalMinutes)
      .slice(0, 10);

    const topSteps: StepStat[] = [...stepMap.values()]
      .map((s) => {
        const total = s.durations.reduce((a, b) => a + b, 0);
        return {
          stepName: s.stepName,
          jobName: s.jobName,
          runs: s.durations.length,
          totalMinutes: Number(total.toFixed(1)),
          avgMinutes: Number((total / Math.max(s.durations.length, 1)).toFixed(2)),
        };
      })
      .sort((a, b) => b.totalMinutes - a.totalMinutes)
      .slice(0, 10);

    const flakyEntries = [...shaOutcomes.values()].filter(
      (e) => e.conclusions.has('failure') && e.conclusions.has('success')
    );
    const flakyMinutes = flakyEntries.reduce((acc, e) => acc + e.failedMinutes, 0);
    const wastedMinutesFromRetries = Number((flakyMinutes + runnerLostMinutes).toFixed(1));

    const estimatedMonthlyMinutes = Math.round(totalMinutesSampled * monthlyFactor);
    const estimatedMonthlyUsd = Math.round(estimatedMonthlyMinutes * ratePerMin);

    const bottleneckFindings: Finding[] = [];
    const top1 = topJobs[0];
    if (top1 && top1.sharePercent >= 25) {
      const saveMin = Math.round(top1.totalMinutes * 0.3 * monthlyFactor);
      const saveUsd = Math.round(saveMin * ratePerMin);
      bottleneckFindings.push({
        id: 'ci-top-bottleneck-job',
        audit: 'bottlenecks',
        severity: top1.sharePercent >= 40 ? 'high' : 'medium',
        target: `${top1.workflow} / ${top1.name}`,
        title: `Single job "${top1.name}" consumes ${top1.sharePercent}% of all CI time (avg ${top1.avgMinutes}m, p95 ${top1.p95Minutes}m)`,
        detail: `Across ${runs.length} sampled runs (${spanDays.toFixed(1)}d), "${top1.name}" used ${top1.totalMinutes}m out of ${totalMinutesSampled.toFixed(1)}m total.`,
        recommendation:
          'Profile its slowest steps, enable incremental/remote caching, or shard/parallelize the job (30% speedup saves the estimate below).',
        estimatedMonthlyMinutesSaved: saveMin,
        estimatedMonthlyUsdSaved: saveUsd,
      });
    }

    const flakeFindings: Finding[] = [];
    if (flakyEntries.length > 0) {
      const monthlyFlakeMin = Math.round(flakyMinutes * monthlyFactor);
      flakeFindings.push({
        id: 'ci-flaky-jobs',
        audit: 'flakes',
        severity: flakyEntries.length >= 3 ? 'high' : 'medium',
        target: [...new Set(flakyEntries.map((e) => e.name))].slice(0, 6).join(', '),
        title: `${flakyEntries.length} flaky job occurrence(s) failed then passed on the same commit`,
        detail: `Flaky jobs (${[...new Set(flakyEntries.map((e) => e.name))].slice(0, 6).join(', ')}) wasted ${flakyMinutes.toFixed(1)}m in the sampled window (~${monthlyFlakeMin}m/mo).`,
        recommendation:
          'Quarantine or fix non-deterministic tests / network dependencies to stop developer context switching.',
        estimatedMonthlyMinutesSaved: monthlyFlakeMin,
        estimatedMonthlyUsdSaved: Math.round(monthlyFlakeMin * ratePerMin),
      });
    }

    if (runnerLostCount > 0) {
      const monthlyLostMin = Math.round(runnerLostMinutes * monthlyFactor);
      flakeFindings.push({
        id: 'ci-runner-lost-interruptions',
        audit: 'flakes',
        severity: runnerLostCount >= 2 ? 'high' : 'medium',
        target: runnerLostJobs.join(', '),
        title: `${runnerLostCount} job(s) failed with empty step conclusion (Spot preemption / OOM / runner lost)`,
        detail: `Jobs terminated mid-flight without a failing step: ${runnerLostJobs.join(', ')} (~${monthlyLostMin}m/mo wasted).`,
        recommendation:
          'Check Spot interruption rates or runner memory peaks; switch long-running/critical jobs to On-Demand or rightsize memory.',
        estimatedMonthlyMinutesSaved: monthlyLostMin,
        estimatedMonthlyUsdSaved: Math.round(monthlyLostMin * ratePerMin),
      });
    }

    const durationMs = Date.now() - start;
    return {
      bottlenecksResult: {
        audit: 'bottlenecks',
        status: 'ok',
        findings: bottleneckFindings,
        durationMs,
      },
      flakesResult: {
        audit: 'flakes',
        status: 'ok',
        findings: flakeFindings,
        durationMs,
      },
      liveSummary: {
        repo,
        lookbackDays: days,
        runsAnalyzed: runs.length,
        jobsAnalyzed: allJobs.length,
        totalMinutesSampled: Number(totalMinutesSampled.toFixed(1)),
        estimatedMonthlyMinutes,
        estimatedMonthlyUsd,
        ratePerMinuteUsd: ratePerMin,
        flakyJobCount: flakyEntries.length,
        runnerLostCount,
        wastedMinutesFromRetries,
        topJobs,
        topSteps,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - start;
    return {
      bottlenecksResult: { audit: 'bottlenecks', status: 'error', message: msg, findings: [], durationMs },
      flakesResult: { audit: 'flakes', status: 'error', message: msg, findings: [], durationMs },
    };
  }
}
