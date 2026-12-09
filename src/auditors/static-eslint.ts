import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditModuleResult, Finding } from '../types.js';

const ESLINT_CONFIG_NAMES = [
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.rules.cjs',
  'eslint.base.cjs',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.json',
];

const REDUNDANT_TS_IMPORT_RULES = ['import/no-unresolved', 'import/named'] as const;

function extractNearestFilesClause(content: string, matchIndex: number): string | undefined {
  const windowStart = Math.max(0, matchIndex - 500);
  const before = content.slice(windowStart, matchIndex);
  // Look for the last `files: [...]` or `"files": [...]` before this rule entry.
  const filesMatches = [...before.matchAll(/['"]?files['"]?\s*:\s*(\[[\s\S]*?\]|['"][^'"]+['"])/g)];
  const last = filesMatches.at(-1);
  return last?.[1];
}

function isJsOnlyFilesClause(filesClause: string | undefined): boolean {
  if (!filesClause) return false;
  const mentionsJs = /\b(?:m|c)?jsx?\b/i.test(filesClause);
  const mentionsTs = /\b(?:m|c)?tsx?\b/i.test(filesClause);
  return mentionsJs && !mentionsTs;
}

function mentionsTsInFilesClause(filesClause: string | undefined): boolean {
  if (!filesClause) return false;
  return /\b(?:m|c)?tsx?\b/i.test(filesClause);
}

export function detectRedundantTsImportRules(content: string): string[] {
  const active: string[] = [];
  for (const rule of REDUNDANT_TS_IMPORT_RULES) {
    const escaped = rule.replace('/', '\\/');
    const activeRe = new RegExp(
      `['"]${escaped}['"]\\s*:\\s*(?:['"](?:error|warn)['"]|[12]|\\[(?:\\s*['"](?:error|warn)['"]|\\s*[12]))`,
      'g'
    );
    const offRe = new RegExp(
      `['"]${escaped}['"]\\s*:\\s*(?:['"]off['"]|0|\\[(?:\\s*['"]off['"]|\\s*0))`,
      'g'
    );

    const activeMatches = [...content.matchAll(activeRe)].filter((m) => {
      const filesClause = extractNearestFilesClause(content, m.index ?? 0);
      return !isJsOnlyFilesClause(filesClause);
    });
    if (activeMatches.length === 0) continue;

    const lastActiveIdx = activeMatches.at(-1)?.index ?? 0;
    const offMatchesAfter = [...content.matchAll(offRe)].filter(
      (m) => (m.index ?? 0) > lastActiveIdx
    );

    // If a subsequent override disables this rule for TS files (or globally), it is not redundant on TS.
    const disabledForTsAfter = offMatchesAfter.some((m) => {
      const filesClause = extractNearestFilesClause(content, m.index ?? 0);
      return !filesClause || mentionsTsInFilesClause(filesClause);
    });

    if (!disabledForTsAfter) {
      active.push(rule);
    }
  }
  return active;
}

export async function runStaticEslintAudit(cwd: string): Promise<AuditModuleResult> {
  const start = Date.now();
  const hasTsConfig = existsSync(join(cwd, 'tsconfig.json')) || existsSync(join(cwd, 'tsconfig.base.json'));
  if (!hasTsConfig) {
    return {
      audit: 'eslint',
      status: 'skipped',
      message: 'No tsconfig.json found (not a TypeScript project)',
      findings: [],
      durationMs: Date.now() - start,
    };
  }

  const candidates = readdirSync(cwd).filter((f) => ESLINT_CONFIG_NAMES.includes(f));
  const findings: Finding[] = [];
  const hits: Array<{ file: string; rules: string[] }> = [];

  for (const file of candidates) {
    const content = readFileSync(join(cwd, file), 'utf8');
    const rules = detectRedundantTsImportRules(content);
    if (rules.length > 0) {
      hits.push({ file, rules });
    }
  }

  if (hits.length > 0) {
    findings.push({
      id: 'eslint-redundant-ts-import-rules',
      audit: 'eslint',
      severity: 'medium',
      target: hits.map((h) => h.file).join(', '),
      title: `ESLint enables ${[...new Set(hits.flatMap((h) => h.rules))].join(', ')} in a TypeScript repo`,
      detail: `Detected in ${hits.map((h) => `${h.file} (${h.rules.join(', ')})`).join('; ')}. TypeScript already checks unresolved imports and named exports; running eslint-import-resolver-typescript duplicates module resolution and typically adds 15-25% wall time & memory to lint jobs.`,
      recommendation:
        'Disable `import/no-unresolved` and `import/named` for `**/*.{ts,tsx}` files (keep them enabled on JS/CJS/MJS files if needed).',
    });
  }

  return {
    audit: 'eslint',
    status: 'ok',
    findings,
    durationMs: Date.now() - start,
  };
}
