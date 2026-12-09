import { createHash } from 'node:crypto';
import type { AuditReport, Finding } from './types.js';

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

function anonymizeFinding(f: Finding): Finding {
  const token = `${f.audit}-${shortHash(f.target)}`;
  return {
    ...f,
    target: token,
    detail: f.target.length >= 4 ? f.detail.split(f.target).join(token) : f.detail,
  };
}

export function anonymizeReport(report: AuditReport): AuditReport {
  const anonRepo = `org-${shortHash(report.repo)}/repo-${shortHash(report.repo + ':name')}`;
  return {
    ...report,
    repo: anonRepo,
    cwd: '<redacted>',
    anonymized: true,
    liveSummary: report.liveSummary
      ? {
          ...report.liveSummary,
          repo: anonRepo,
        }
      : undefined,
    results: report.results.map((r) => ({
      ...r,
      findings: r.findings.map(anonymizeFinding),
    })),
    findings: report.findings.map(anonymizeFinding),
  };
}
