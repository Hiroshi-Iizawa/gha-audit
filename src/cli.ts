import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { formatJson, formatMarkdown, formatTerminal } from './formatters.js';
import { runAudit } from './runner.js';
import type { AuditId } from './types.js';
import { ALL_AUDITS } from './types.js';

type OutputFormat = 'terminal' | 'markdown' | 'json';

interface ParsedArgs {
  cwd: string;
  repo?: string;
  format: OutputFormat;
  out?: string;
  only?: AuditId[];
  offline: boolean;
  days: number;
  maxRuns: number;
  ratePerMin: number;
  anonymize: boolean;
  help: boolean;
}

function printHelp(): void {
  console.log(`
gha-audit — 100% ReadOnly GitHub Actions CI/CD audit CLI (local execution, zero telemetry)

Usage:
  gha-audit [options]

Options:
  --cwd <dir>               Target repository directory (default: current directory)
  --repo <owner/name>       GitHub repository slug (auto-detected from git remote origin)
  --format <type>           Output format: terminal | markdown | json (default: terminal)
  --out <path>              Write report to file
  --only <list>             Comma-separated audits: ${ALL_AUDITS.join(',')}
  --offline                 Run local static checks only (no GitHub API calls)
  --days <n>                GitHub Actions lookback days (default: 7)
  --runs <n>                Max completed runs to inspect (default: 60, max: 100)
  --rate-per-min <usd>      Runner cost per minute in USD (default: 0.008)
  --anonymize               Hash repo name and targets before outputting
  -h, --help                Show this help
`.trim());
}

export function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    cwd: process.cwd(),
    format: 'terminal',
    offline: false,
    days: 7,
    maxRuns: 60,
    ratePerMin: 0.008,
    anonymize: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      args.help = true;
    } else if (token === '--offline') {
      args.offline = true;
    } else if (token === '--anonymize') {
      args.anonymize = true;
    } else if (token === '--cwd' && argv[i + 1]) {
      args.cwd = resolve(argv[++i]!);
    } else if (token === '--repo' && argv[i + 1]) {
      args.repo = argv[++i];
    } else if (token === '--format' && argv[i + 1]) {
      const val = argv[++i] as OutputFormat;
      if (!['terminal', 'markdown', 'json'].includes(val)) {
        throw new Error(`Invalid --format "${val}". Use terminal, markdown, or json.`);
      }
      args.format = val;
    } else if (token === '--out' && argv[i + 1]) {
      args.out = argv[++i];
    } else if (token === '--days' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 1 || n > 90) throw new Error('--days must be 1..90.');
      args.days = Math.floor(n);
    } else if (token === '--runs' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n < 1 || n > 100) throw new Error('--runs must be 1..100.');
      args.maxRuns = Math.floor(n);
    } else if (token === '--rate-per-min' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error('--rate-per-min must be > 0.');
      args.ratePerMin = n;
    } else if (token === '--only' && argv[i + 1]) {
      const parts = argv[++i]!.split(',').map((s) => s.trim()) as AuditId[];
      for (const p of parts) {
        if (!ALL_AUDITS.includes(p)) {
          throw new Error(`Unknown audit "${p}". Valid: ${ALL_AUDITS.join(', ')}`);
        }
      }
      args.only = parts;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    printHelp();
    return;
  }

  process.stderr.write(`Running gha-audit (cwd=${parsed.cwd}${parsed.offline ? ', offline' : ''})...\n`);

  const report = await runAudit({
    cwd: parsed.cwd,
    repo: parsed.repo,
    only: parsed.only,
    offline: parsed.offline,
    days: parsed.days,
    maxRuns: parsed.maxRuns,
    ratePerMin: parsed.ratePerMin,
    anonymize: parsed.anonymize,
  });

  const output =
    parsed.format === 'json'
      ? formatJson(report)
      : parsed.format === 'markdown'
        ? formatMarkdown(report)
        : formatTerminal(report);

  if (parsed.out) {
    writeFileSync(parsed.out, output + '\n', 'utf8');
    process.stderr.write(`Report written to ${parsed.out}\n`);
  } else {
    console.log(output);
  }
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(1);
});
