import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import type { AuditModuleResult, Finding } from '../types.js';

interface WorkflowDoc {
  name?: string;
  on?: unknown;
  concurrency?: unknown;
  jobs?: Record<
    string,
    {
      name?: string;
      'runs-on'?: unknown;
      steps?: Array<{
        name?: string;
        uses?: string;
        with?: Record<string, unknown>;
        run?: string;
      }>;
    }
  >;
}

function getPullRequestTrigger(onField: unknown): { present: boolean; hasPathFilter: boolean } {
  if (!onField) return { present: false, hasPathFilter: false };
  if (typeof onField === 'string') {
    return { present: onField === 'pull_request', hasPathFilter: false };
  }
  if (Array.isArray(onField)) {
    return { present: onField.includes('pull_request'), hasPathFilter: false };
  }
  if (typeof onField === 'object') {
    const rec = onField as Record<string, unknown>;
    if (!('pull_request' in rec)) return { present: false, hasPathFilter: false };
    const pr = rec.pull_request;
    if (pr && typeof pr === 'object') {
      const prObj = pr as Record<string, unknown>;
      const hasPathFilter =
        Array.isArray(prObj.paths) ||
        Array.isArray(prObj['paths-ignore']);
      return { present: true, hasPathFilter };
    }
    return { present: true, hasPathFilter: false };
  }
  return { present: false, hasPathFilter: false };
}

function hasCancelInProgress(concurrency: unknown): boolean {
  if (!concurrency || typeof concurrency !== 'object') return false;
  const val = (concurrency as Record<string, unknown>)['cancel-in-progress'];
  if (val === true) return true;
  if (typeof val === 'string' && val.includes('pull_request')) return true;
  return false;
}

export function analyzeWorkflowYaml(
  filename: string,
  content: string
): {
  missingConcurrency: boolean;
  missingPathFilter: boolean;
  missingNodeCache: boolean;
  missingDockerCache: boolean;
  isPrWorkflow: boolean;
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
    };
  }
  if (!doc || typeof doc !== 'object') {
    return {
      missingConcurrency: false,
      missingPathFilter: false,
      missingNodeCache: false,
      missingDockerCache: false,
      isPrWorkflow: false,
    };
  }

  const pr = getPullRequestTrigger(doc.on);
  const missingConcurrency = pr.present && !hasCancelInProgress(doc.concurrency);
  const missingPathFilter = pr.present && !pr.hasPathFilter;

  let missingNodeCache = false;
  let missingDockerCache = false;

  const jobs = doc.jobs ?? {};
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
  };
}

export async function runStaticWorkflowsAudit(cwd: string): Promise<AuditModuleResult> {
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

  const noConcurrency: string[] = [];
  const noPathFilter: string[] = [];
  const noNodeCache: string[] = [];
  const noDockerCache: string[] = [];

  for (const f of files) {
    const content = readFileSync(join(wfDir, f), 'utf8');
    const res = analyzeWorkflowYaml(f, content);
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
