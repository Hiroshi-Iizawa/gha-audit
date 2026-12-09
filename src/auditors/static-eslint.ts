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

export function detectRedundantTsImportRules(content: string): string[] {
  const active: string[] = [];
  for (const rule of REDUNDANT_TS_IMPORT_RULES) {
    const escaped = rule.replace('/', '\\/');
    const activeRe = new RegExp(`['"]${escaped}['"]\\s*:\\s*(['"](?:error|warn)['"]|[12]|\\[(?:\\s*['"](?:error|warn)['"]|\\s*[12]))`);
    if (activeRe.test(content)) {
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
