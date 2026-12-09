export type AuditId = 'workflows' | 'eslint' | 'bottlenecks' | 'flakes';

export type Severity = 'high' | 'medium' | 'low' | 'info';

export interface Finding {
  id: string;
  audit: AuditId;
  severity: Severity;
  target: string;
  title: string;
  detail: string;
  recommendation: string;
  estimatedMonthlyMinutesSaved?: number;
  estimatedMonthlyUsdSaved?: number;
}

export interface JobStat {
  name: string;
  workflow: string;
  runs: number;
  failures: number;
  totalMinutes: number;
  avgMinutes: number;
  p95Minutes: number;
  sharePercent: number;
}

export interface StepStat {
  stepName: string;
  jobName: string;
  runs: number;
  totalMinutes: number;
  avgMinutes: number;
}

export interface LiveSummary {
  repo: string;
  lookbackDays: number;
  runsAnalyzed: number;
  jobsAnalyzed: number;
  totalMinutesSampled: number;
  estimatedMonthlyMinutes: number;
  estimatedMonthlyUsd: number;
  ratePerMinuteUsd: number;
  flakyJobCount: number;
  runnerLostCount: number;
  wastedMinutesFromRetries: number;
  topJobs: JobStat[];
  topSteps: StepStat[];
}

export interface AuditModuleResult {
  audit: AuditId;
  status: 'ok' | 'skipped' | 'error';
  message?: string;
  findings: Finding[];
  durationMs: number;
}

export interface AuditReport {
  generatedAt: string;
  repo: string;
  cwd: string;
  anonymized: boolean;
  liveSummary?: LiveSummary;
  results: AuditModuleResult[];
  findings: Finding[];
  totalEstimatedMonthlyMinutesSaved: number;
  totalEstimatedMonthlyUsdSaved: number;
}

export interface AuditOptions {
  cwd: string;
  repo?: string;
  only?: AuditId[];
  offline?: boolean;
  days?: number;
  maxRuns?: number;
  ratePerMin?: number;
  anonymize?: boolean;
}

export const ALL_AUDITS: readonly AuditId[] = [
  'workflows',
  'eslint',
  'bottlenecks',
  'flakes',
] as const;
