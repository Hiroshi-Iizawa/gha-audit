import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { AuditModuleResult, Finding } from '../types.js';

interface WorkflowJob {
  name?: string;
  if?: unknown;
  needs?: unknown;
  outputs?: Record<string, unknown>;
  'runs-on'?: unknown;
  steps?: Array<{
    name?: string;
    uses?: string;
    with?: Record<string, unknown>;
    run?: string;
  }>;
}

interface WorkflowDoc {
  name?: string;
  on?: unknown;
  concurrency?: unknown;
  jobs?: Record<string, WorkflowJob>;
}

const CODE_CHANGE_PR_TYPES = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

function getPullRequestTrigger(onField: unknown): {
  present: boolean;
  isCodeChangeTrigger: boolean;
  hasPathFilter: boolean;
  branches: string[];
} {
  if (!onField) {
    return { present: false, isCodeChangeTrigger: false, hasPathFilter: false, branches: [] };
  }
  if (typeof onField === 'string') {
    const present = onField === 'pull_request';
    return { present, isCodeChangeTrigger: present, hasPathFilter: false, branches: [] };
  }
  if (Array.isArray(onField)) {
    const present = onField.includes('pull_request');
    return { present, isCodeChangeTrigger: present, hasPathFilter: false, branches: [] };
  }
  if (typeof onField === 'object') {
    const rec = onField as Record<string, unknown>;
    if (!('pull_request' in rec)) {
      return { present: false, isCodeChangeTrigger: false, hasPathFilter: false, branches: [] };
    }
    const pr = rec.pull_request;
    if (pr && typeof pr === 'object') {
      const prObj = pr as Record<string, unknown>;
      const hasPathFilter = Array.isArray(prObj.paths) || Array.isArray(prObj['paths-ignore']);
      const types = Array.isArray(prObj.types)
        ? prObj.types.filter((t): t is string => typeof t === 'string')
        : null;
      const isCodeChangeTrigger =
        types === null || types.length === 0 || types.some((t) => CODE_CHANGE_PR_TYPES.has(t));
      const branches = Array.isArray(prObj.branches)
        ? prObj.branches.filter((b): b is string => typeof b === 'string')
        : [];
      return { present: true, isCodeChangeTrigger, hasPathFilter, branches };
    }
    return { present: true, isCodeChangeTrigger: true, hasPathFilter: false, branches: [] };
  }
  return { present: false, isCodeChangeTrigger: false, hasPathFilter: false, branches: [] };
}

function getWorkflowRunTargets(onField: unknown): string[] {
  if (!onField || typeof onField !== 'object' || Array.isArray(onField)) return [];
  const wr = (onField as Record<string, unknown>).workflow_run;
  if (!wr || typeof wr !== 'object') return [];
  const workflows = (wr as Record<string, unknown>).workflows;
  return Array.isArray(workflows)
    ? workflows.filter((w): w is string => typeof w === 'string')
    : [];
}

function hasInJobPathFiltering(jobs: Record<string, WorkflowJob>): boolean {
  const jobEntries = Object.entries(jobs);
  let hasOutputsClassifierJob = false;
  let hasNeedsOutputsGate = false;

  for (const [, job] of jobEntries) {
    const steps = job?.steps ?? [];
    for (const step of steps) {
      const uses = step?.uses ?? '';
      if (
        uses.startsWith('dorny/paths-filter@') ||
        uses.startsWith('tj-actions/changed-files@')
      ) {
        return true;
      }
    }
    if (job?.outputs && Object.keys(job.outputs).length > 0) {
      hasOutputsClassifierJob = true;
    }
    if (typeof job?.if === 'string' && /needs\.[^.\s]+\.outputs\./.test(job.if)) {
      hasNeedsOutputsGate = true;
    }
  }

  // A classifier/plan job that exposes outputs and gates downstream jobs via `if: needs.<job>.outputs.*`
  // is the standard GitHub Actions pattern for skipping heavy work on required checks without `paths:`.
  return hasOutputsClassifierJob && hasNeedsOutputsGate;
}

function hasAnyCheckoutStep(jobs: Record<string, WorkflowJob>): boolean {
  for (const job of Object.values(jobs)) {
    for (const step of job?.steps ?? []) {
      if ((step?.uses ?? '').startsWith('actions/checkout@')) {
        return true;
      }
    }
  }
  return false;
}

function isRequiredWorkflow(
  doc: WorkflowDoc,
  requiredCheckContexts?: Set<string>,
  rollupUpstreamNames?: Set<string>
): boolean {
  if (doc.name && rollupUpstreamNames?.has(doc.name)) {
    return true;
  }
  if (!requiredCheckContexts || requiredCheckContexts.size === 0) {
    return false;
  }
  if (doc.name && requiredCheckContexts.has(doc.name)) {
    return true;
  }
  for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
    if (requiredCheckContexts.has(jobId)) return true;
    if (job?.name && requiredCheckContexts.has(job.name)) return true;
  }
  return false;
}

function hasCancelInProgress(concurrency: unknown): boolean {
  if (!concurrency || typeof concurrency !== 'object') return false;
  const val = (concurrency as Record<string, unknown>)['cancel-in-progress'];
  if (val === true) return true;
  if (typeof val === 'string' && val.includes('pull_request')) return true;
  return false;
}

export interface AnalyzeWorkflowOptions {
  requiredCheckContexts?: Set<string>;
  rollupUpstreamNames?: Set<string>;
}

export function analyzeWorkflowYaml(
  filename: string,
  content: string,
  options: AnalyzeWorkflowOptions = {}
): {
  missingConcurrency: boolean;
  missingPathFilter: boolean;
  missingNodeCache: boolean;
  missingDockerCache: boolean;
  isPrWorkflow: boolean;
  workflowName?: string;
  prBranches: string[];
  workflowRunTargets: string[];
} {
  let doc: WorkflowDoc | null = null;
  try {
    doc = YAML.parse(content) as WorkflowDoc | null;
  } catch {
    return {
      missingConcurrency: false,
      missingPathFilter: false,
      missingNodeCache: false,
      missingDockerCache: false,
      isPrWorkflow: false,
      prBranches: [],
      workflowRunTargets: [],
    };
  }
  if (!doc || typeof doc !== 'object') {
    return {
      missingConcurrency: false,
      missingPathFilter: false,
      missingNodeCache: false,
      missingDockerCache: false,
      isPrWorkflow: false,
      prBranches: [],
      workflowRunTargets: [],
    };
  }

  const pr = getPullRequestTrigger(doc.on);
  const jobs = doc.jobs ?? {};
  const missingConcurrency = pr.isCodeChangeTrigger && !hasCancelInProgress(doc.concurrency);
  const skipPathFilter =
    !pr.isCodeChangeTrigger ||
    pr.hasPathFilter ||
    !hasAnyCheckoutStep(jobs) ||
    hasInJobPathFiltering(jobs) ||
    isRequiredWorkflow(doc, options.requiredCheckContexts, options.rollupUpstreamNames);
  const missingPathFilter = pr.present && !skipPathFilter;

  let missingNodeCache = false;
  let missingDockerCache = false;

  for (const job of Object.values(jobs)) {
    const steps = job?.steps ?? [];
    for (const step of steps) {
      const uses = step?.uses ?? '';
      const withObj = step?.with ?? {};
      if (uses.startsWith('actions/setup-node@') && !('cache' in withObj)) {
        // Ignore if another step in the same job explicitly uses actions/cache
        const hasExplicitCache = steps.some((s) => (s?.uses ?? '').startsWith('actions/cache@'));
        if (!hasExplicitCache) {
          missingNodeCache = true;
        }
      }
      if (
        uses.startsWith('docker/build-push-action@') &&
        !('cache-from' in withObj) &&
        !('cache-to' in withObj)
      ) {
        missingDockerCache = true;
      }
    }
  }

  void filename;
  return {
    missingConcurrency,
    missingPathFilter,
    missingNodeCache,
    missingDockerCache,
    isPrWorkflow: pr.present,
    workflowName: doc.name,
    prBranches: pr.branches,
    workflowRunTargets: getWorkflowRunTargets(doc.on),
  };
}

export function collectPrTargetBranches(cwd: string): string[] {
  const wfDir = join(cwd, '.github', 'workflows');
  if (!existsSync(wfDir)) return [];
  const branches = new Set<string>();
  const files = readdirSync(wfDir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .sort();
  for (const f of files) {
    try {
      const content = readFileSync(join(wfDir, f), 'utf8');
      const doc = YAML.parse(content) as WorkflowDoc | null;
      if (!doc || typeof doc !== 'object') continue;
      for (const b of getPullRequestTrigger(doc.on).branches) {
        if (!b.includes('*') && !b.startsWith('!')) branches.add(b);
      }
    } catch {
      // Ignore malformed YAML
    }
  }
  return [...branches];
}

export async function runStaticWorkflowsAudit(
  cwd: string,
  options: { requiredCheckContexts?: Set<string> } = {}
): Promise<AuditModuleResult> {
  const start = Date.now();
  const wfDir = join(cwd, '.github', 'workflows');
  if (!existsSync(wfDir)) {
    return {
      audit: 'workflows',
      status: 'skipped',
      message: `No .github/workflows directory found in ${cwd}`,
      findings: [],
      durationMs: Date.now() - start,
    };
  }

  const files = readdirSync(wfDir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .sort();

  const contents = files.map((f) => ({
    file: f,
    content: readFileSync(join(wfDir, f), 'utf8'),
  }));

  // First pass: discover workflows referenced by any `on.workflow_run.workflows` rollup aggregator.
  // Adding `paths:` to an upstream workflow breaks the rollup when skipped, so exclude them.
  const rollupUpstreamNames = new Set<string>();
  for (const { file, content } of contents) {
    const pre = analyzeWorkflowYaml(file, content);
    for (const target of pre.workflowRunTargets) {
      rollupUpstreamNames.add(target);
    }
  }

  const noConcurrency: string[] = [];
  const noPathFilter: string[] = [];
  const noNodeCache: string[] = [];
  const noDockerCache: string[] = [];

  for (const { file: f, content } of contents) {
    const res = analyzeWorkflowYaml(f, content, {
      requiredCheckContexts: options.requiredCheckContexts,
      rollupUpstreamNames,
    });
    if (res.missingConcurrency) noConcurrency.push(`.github/workflows/${f}`);
    if (res.missingPathFilter) noPathFilter.push(`.github/workflows/${f}`);
    if (res.missingNodeCache) noNodeCache.push(`.github/workflows/${f}`);
    if (res.missingDockerCache) noDockerCache.push(`.github/workflows/${f}`);
  }

  const findings: Finding[] = [];

  if (noConcurrency.length > 0) {
    findings.push({
      id: 'wf-missing-concurrency',
      audit: 'workflows',
      severity: noConcurrency.length >= 3 ? 'high' : 'medium',
      target: noConcurrency.slice(0, 8).join(', '),
      title: `${noConcurrency.length} PR workflow(s) missing concurrency cancel-in-progress`,
      detail: `Without concurrency.cancel-in-progress: true, pushing a new commit leaves outdated PR runs burning runner minutes until completion. Files: ${noConcurrency.slice(0, 8).join(', ')}${noConcurrency.length > 8 ? ` (+${noConcurrency.length - 8} more)` : ''}.`,
      recommendation:
        'Add `concurrency: { group: ${{ github.workflow }}-${{ github.ref }}, cancel-in-progress: true }` to PR workflows.',
    });
  }

  if (noPathFilter.length > 0) {
    findings.push({
      id: 'wf-missing-paths-ignore',
      audit: 'workflows',
      severity: 'medium',
      target: noPathFilter.slice(0, 8).join(', '),
      title: `${noPathFilter.length} PR workflow(s) have no paths / paths-ignore filter`,
      detail: `Docs-only or markdown-only PRs still trigger these workflows. Files: ${noPathFilter.slice(0, 8).join(', ')}${noPathFilter.length > 8 ? ` (+${noPathFilter.length - 8} more)` : ''}.`,
      recommendation:
        'Add `paths-ignore: ["docs/**", "**.md"]` or scoped `paths:` filters (or use a lightweight dorny/paths-filter gate).',
    });
  }

  if (noNodeCache.length > 0) {
    findings.push({
      id: 'wf-missing-node-cache',
      audit: 'workflows',
      severity: 'low',
      target: noNodeCache.slice(0, 8).join(', '),
      title: `${noNodeCache.length} workflow(s) use actions/setup-node without cache`,
      detail: `Dependencies may be re-downloaded on every run. Files: ${noNodeCache.slice(0, 8).join(', ')}.`,
      recommendation:
        'Set `cache: pnpm` (or `npm` / `yarn`) on `actions/setup-node` or add `actions/cache`.',
    });
  }

  if (noDockerCache.length > 0) {
    findings.push({
      id: 'wf-missing-docker-cache',
      audit: 'workflows',
      severity: 'medium',
      target: noDockerCache.slice(0, 8).join(', '),
      title: `${noDockerCache.length} Docker build workflow(s) have no Buildx cache (cache-from / cache-to)`,
      detail: `Docker layers are rebuilt from scratch on every run. Files: ${noDockerCache.slice(0, 8).join(', ')}.`,
      recommendation:
        'Configure `cache-from: type=gha` and `cache-to: type=gha,mode=max` (or registry cache) on `docker/build-push-action`.',
    });
  }

  return {
    audit: 'workflows',
    status: 'ok',
    findings,
    durationMs: Date.now() - start,
  };
}
