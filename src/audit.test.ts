import { describe, expect, it } from 'vitest';
import { anonymizeReport } from './anonymize.js';
import { isRunnerLostJob } from './auditors/live-actions.js';
import { detectRedundantTsImportRules } from './auditors/static-eslint.js';
import { analyzeWorkflowYaml } from './auditors/static-workflows.js';
import { formatMarkdown, formatTerminal } from './formatters.js';
import type { AuditReport } from './types.js';

describe('analyzeWorkflowYaml', () => {
  it('flags missing concurrency, paths-ignore, and setup-node cache on PR workflows', () => {
    const yml = `
name: CI
on:
  pull_request:
    branches: [main]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm test
`;
    const res = analyzeWorkflowYaml('ci.yml', yml);
    expect(res.isPrWorkflow).toBe(true);
    expect(res.missingConcurrency).toBe(true);
    expect(res.missingPathFilter).toBe(true);
    expect(res.missingNodeCache).toBe(true);
    expect(res.missingDockerCache).toBe(false);
  });

  it('passes well-configured PR workflows', () => {
    const yml = `
name: CI
on:
  pull_request:
    paths-ignore: ['docs/**', '**.md']
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: pnpm
`;
    const res = analyzeWorkflowYaml('ci.yml', yml);
    expect(res.missingConcurrency).toBe(false);
    expect(res.missingPathFilter).toBe(false);
    expect(res.missingNodeCache).toBe(false);
  });

  it('skips missingPathFilter for lifecycle-only PR triggers (e.g. types: [closed])', () => {
    const yml = `
name: Post-merge Notify
on:
  pull_request:
    types: [closed]
    branches: [main]
jobs:
  notify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: echo merged
`;
    const res = analyzeWorkflowYaml('notify.yml', yml);
    expect(res.missingConcurrency).toBe(false);
    expect(res.missingPathFilter).toBe(false);
  });

  it('skips missingPathFilter for metadata-only PR workflows without checkout', () => {
    const yml = `
name: PR Label Check
on:
  pull_request:
    branches: [main]
concurrency:
  group: label-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  label:
    runs-on: ubuntu-latest
    steps:
      - run: echo check labels
`;
    const res = analyzeWorkflowYaml('label.yml', yml);
    expect(res.missingPathFilter).toBe(false);
  });

  it('skips missingPathFilter when workflow uses dorny/paths-filter or classifier job outputs', () => {
    const dornyYml = `
name: Scoped Check
on:
  pull_request:
    branches: [main]
concurrency:
  group: scoped-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  changes:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: dorny/paths-filter@v3
`;
    expect(analyzeWorkflowYaml('dorny.yml', dornyYml).missingPathFilter).toBe(false);

    const classifierYml = `
name: Coverage Gate
on:
  pull_request:
    branches: [main]
concurrency:
  group: cov-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  classify:
    runs-on: ubuntu-latest
    outputs:
      run_heavy: \${{ steps.c.outputs.run_heavy }}
    steps:
      - uses: actions/checkout@v4
      - id: c
        run: echo "run_heavy=true" >> "$GITHUB_OUTPUT"
  heavy:
    needs: classify
    if: needs.classify.outputs.run_heavy == 'true'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`;
    expect(analyzeWorkflowYaml('cov.yml', classifierYml).missingPathFilter).toBe(false);
  });

  it('skips missingPathFilter for required status checks and rollup upstream workflows', () => {
    const yml = `
name: Guard Light
on:
  pull_request:
    branches: [stg]
concurrency:
  group: guard-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  guard:
    name: Light guards (fail-closed)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: node scripts/guard.mjs
`;
    expect(analyzeWorkflowYaml('guard.yml', yml).missingPathFilter).toBe(true);
    expect(
      analyzeWorkflowYaml('guard.yml', yml, {
        requiredCheckContexts: new Set(['Light guards (fail-closed)']),
      }).missingPathFilter
    ).toBe(false);
    expect(
      analyzeWorkflowYaml('guard.yml', yml, {
        rollupUpstreamNames: new Set(['Guard Light']),
      }).missingPathFilter
    ).toBe(false);
  });
});

describe('detectRedundantTsImportRules', () => {
  it('detects active import/no-unresolved and import/named rules', () => {
    expect(
      detectRedundantTsImportRules(`rules: { 'import/no-unresolved': 'error', 'import/named': 2 }`)
    ).toEqual(['import/no-unresolved', 'import/named']);
    expect(
      detectRedundantTsImportRules(`rules: { 'import/no-unresolved': 'off', 'import/named': 0 }`)
    ).toEqual([]);
  });

  it('ignores rules that are turned off for TS files in a subsequent override', () => {
    const cfg = `
      {
        files: ['apps/**/*.{ts,tsx,js,jsx}'],
        rules: {
          'import/no-unresolved': 'error',
          'import/named': 'error',
        },
      },
      {
        files: ['apps/**/*.{ts,tsx}'],
        rules: {
          'import/no-unresolved': 'off',
          'import/named': 'off',
        },
      }
    `;
    expect(detectRedundantTsImportRules(cfg)).toEqual([]);
  });

  it('ignores rules enabled only for JS/CJS/MJS files', () => {
    const cfg = `
      {
        files: ['scripts/**/*.{js,cjs,mjs}'],
        rules: {
          'import/no-unresolved': 'error',
          'import/named': 'error',
        },
      }
    `;
    expect(detectRedundantTsImportRules(cfg)).toEqual([]);
  });
});

describe('isRunnerLostJob', () => {
  it('detects Spot preemption / runner disappearance (failed job with null step conclusion)', () => {
    expect(
      isRunnerLostJob({
        conclusion: 'failure',
        steps: [
          { name: 'Checkout', status: 'completed', conclusion: 'success', started_at: null, completed_at: null },
          { name: 'Test', status: 'completed', conclusion: null, started_at: null, completed_at: null },
        ],
      })
    ).toBe(true);

    expect(
      isRunnerLostJob({
        conclusion: 'failure',
        steps: [
          { name: 'Test', status: 'completed', conclusion: 'failure', started_at: null, completed_at: null },
        ],
      })
    ).toBe(false);
  });
});

describe('anonymizeReport & formatters', () => {
  it('anonymizes repo name and formats markdown/terminal output', () => {
    const report: AuditReport = {
      generatedAt: '2026-12-09T00:00:00.000Z',
      repo: 'acme/secret-app',
      cwd: '/Users/dev/secret-app',
      anonymized: false,
      results: [],
      findings: [
        {
          id: 'wf-missing-concurrency',
          audit: 'workflows',
          severity: 'high',
          target: '.github/workflows/ci.yml',
          title: '1 PR workflow missing concurrency',
          detail: 'Missing in .github/workflows/ci.yml',
          recommendation: 'Add concurrency cancel-in-progress.',
          estimatedMonthlyMinutesSaved: 500,
          estimatedMonthlyUsdSaved: 4,
        },
      ],
      totalEstimatedMonthlyMinutesSaved: 500,
      totalEstimatedMonthlyUsdSaved: 4,
    };

    const anon = anonymizeReport(report);
    expect(anon.anonymized).toBe(true);
    expect(anon.repo).not.toContain('acme');
    expect(anon.cwd).toBe('<redacted>');
    expect(formatMarkdown(anon)).toContain('# GitHub Actions CI/CD Audit Report');
    expect(formatTerminal(anon)).toContain('[HIGH]');
  });
});
