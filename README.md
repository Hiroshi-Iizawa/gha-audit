# gha-audit

**100% ReadOnly · Local Execution · Zero Telemetry**

English | [日本語](./README.ja.md)

An open-source CLI that audits your GitHub Actions workflows and recent run history locally in ~10–15 seconds to surface concrete CI time, flake, and runner cost savings.

### What it checks (6 audits)

**Local Static Checks (instant, works offline):**
1. **Missing `concurrency: cancel-in-progress: true`** on PR workflows (outdated commits keep burning runner minutes)
2. **Missing `paths` / `paths-ignore`** on PR workflows (docs-only PRs triggering heavy CI)
3. **Missing dependency / Docker Buildx cache** (`actions/setup-node` without `cache`, `docker/build-push-action` without `cache-from`)
4. **Redundant ESLint TypeScript import rules** (`import/no-unresolved` / `import/named` duplicating `tsc`)

**Live GitHub Actions Checks (uses `GITHUB_TOKEN` or `gh auth token`, 100% ReadOnly):**
5. **Top Bottleneck Jobs & Slowest Steps** — share of total CI time, avg/p95 durations, estimated monthly minutes & cost
6. **Flaky Jobs & Spot / Runner-Lost Interruptions** — jobs that failed then passed on the same commit, and mid-flight runner disappearances (empty step conclusion)

## Quick Start

```bash
# Run in your repository directory (auto-detects git remote & gh auth token)
npx gha-audit

# Static checks only (zero API calls)
npx gha-audit --offline

# Export anonymized Markdown report for Slack / team review
npx gha-audit --format markdown --anonymize --out gha-audit-report.md
```

## Security & Minimal Dependencies

- **100% ReadOnly & local**: Zero external telemetry; calls only `api.github.com` when live checks are enabled.
- Uses Node 20+ built-in `fetch` (only 1 runtime dependency: `yaml`).

## License

MIT © [Hiroshi Iizawa](./LICENSE)
