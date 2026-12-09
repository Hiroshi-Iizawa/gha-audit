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
