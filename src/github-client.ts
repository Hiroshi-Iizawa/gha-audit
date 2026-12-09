import { execFileSync } from 'node:child_process';

export function detectRepoFromGit(cwd: string): string | undefined {
  try {
    const url = execFileSync('git', ['-C', cwd, 'remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = url.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
    return match?.[1];
  } catch {
    return undefined;
  }
}

export function resolveGitHubToken(): string | undefined {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try {
    const tok = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return tok || undefined;
  } catch {
    return undefined;
  }
}

export async function ghGetJson<T>(path: string, token: string): Promise<T> {
  const url = path.startsWith('https://') ? path : `https://api.github.com${path}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'gha-audit-cli',
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status} on ${path}: ${body.slice(0, 160)}`);
  }
  return (await res.json()) as T;
}

interface BranchProtectionResponse {
  required_status_checks?: {
    contexts?: string[];
    checks?: Array<{ context?: string }>;
  };
}

interface RulesetSummary {
  id: number;
  enforcement?: string;
  target?: string;
}

interface RulesetDetail {
  rules?: Array<{
    type?: string;
    parameters?: {
      required_status_checks?: Array<{ context?: string }>;
    };
  }>;
}

/**
 * Best-effort ReadOnly fetch of required status check contexts from GitHub
 * Branch Protection and active branch Rulesets. Fails open to an empty Set
 * if the token does not have permission to read branch protection / rulesets.
 */
export async function fetchRequiredStatusCheckContexts(
  repo: string,
  token: string,
  branches: string[] = []
): Promise<Set<string>> {
  const contexts = new Set<string>();

  const uniqueBranches = [...new Set(branches)].slice(0, 4);
  if (uniqueBranches.length === 0) {
    try {
      const repoInfo = await ghGetJson<{ default_branch?: string }>(`/repos/${repo}`, token);
      if (repoInfo.default_branch) uniqueBranches.push(repoInfo.default_branch);
    } catch {
      // Ignore; fail open
    }
  }

  await Promise.all([
    ...uniqueBranches.map(async (branch) => {
      try {
        const prot = await ghGetJson<BranchProtectionResponse>(
          `/repos/${repo}/branches/${encodeURIComponent(branch)}/protection`,
          token
        );
        for (const ctx of prot.required_status_checks?.contexts ?? []) {
          if (ctx) contexts.add(ctx);
        }
        for (const chk of prot.required_status_checks?.checks ?? []) {
          if (chk.context) contexts.add(chk.context);
        }
      } catch {
        // 403/404 is normal when branch is unprotected or token lacks administration:read
      }
    }),
    (async () => {
      try {
        const rulesets = await ghGetJson<RulesetSummary[]>(`/repos/${repo}/rulesets`, token);
        const activeBranchRulesets = rulesets.filter(
          (r) => r.enforcement === 'active' && r.target === 'branch'
        );
        await Promise.all(
          activeBranchRulesets.map(async (rs) => {
            try {
              const detail = await ghGetJson<RulesetDetail>(
                `/repos/${repo}/rulesets/${rs.id}`,
                token
              );
              for (const rule of detail.rules ?? []) {
                if (rule.type === 'required_status_checks') {
                  for (const chk of rule.parameters?.required_status_checks ?? []) {
                    if (chk.context) contexts.add(chk.context);
                  }
                }
              }
            } catch {
              // Ignore individual ruleset fetch errors
            }
          })
        );
      } catch {
        // Ignore if rulesets endpoint is unavailable or unauthorized
      }
    })(),
  ]);

  return contexts;
}
