import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { mergeDependabot } from '../.github/scripts/dependabot-merge.js';

const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);
const squash = 'c'.repeat(40);
const repository = { full_name: 'enthouan/simplelogin-mcp' };
const actor = { login: 'dependabot[bot]' };
const branch = 'dependabot/npm_and_yarn/production-minor-patch-123';
const success = { status: 'completed', conclusion: 'success' };

function fixture() {
  const run = {
    ...success,
    actor,
    repository,
    head_repository: repository,
    head_sha: sha,
    head_branch: branch,
    run_number: 15,
    run_attempt: 2,
    pull_requests: [] as { number: number; head: { sha: string }; base: { ref: string } }[],
  };
  const ci = {
    ...run,
    id: 11,
    workflow_id: 101,
    path: '.github/workflows/ci.yml',
    event: 'pull_request',
  };
  const policy = {
    ...run,
    id: 12,
    workflow_id: 102,
    run_attempt: 3,
    path: '.github/workflows/dependabot-policy.yml',
    event: 'pull_request',
  };
  const step = { ...success, name: 'Eligible for automatic merge' };
  const job = { ...success, head_sha: sha, run_attempt: 2 };
  const checks = ['check', 'docker'].map((name) => ({ ...job, name, run_id: 11 }));
  const decision = {
    ...job,
    run_id: 12,
    run_attempt: 3,
    name: `Dependabot 181 at ${sha}`,
    steps: [step],
  };
  const entry = { path: policy.path, type: 'blob', mode: '100644', sha: 'd'.repeat(40) };
  const trustedTree = { truncated: false, tree: [entry] };
  const headTree = structuredClone(trustedTree);
  const current = {
    number: 181,
    state: 'open',
    merged: false,
    draft: false,
    commits: 1,
    user: actor,
    head: { repo: repository, ref: branch, sha },
    base: { repo: repository, ref: 'main', sha: base },
    mergeable: true,
    mergeable_state: 'clean',
  };
  const commit = {
    sha,
    author: actor,
    parents: [{ sha: base }],
    commit: { verification: { verified: true } },
  };
  const main = { protected: true, commit: { sha: base } };
  const threads = { pageInfo: { hasNextPage: false }, nodes: [{ isResolved: true }] };
  const runs = [ci];
  const merge = vi.fn(() => ({ merged: true, sha: squash }));
  function respond(path: string, body?: object): unknown {
    if (path.startsWith('pulls?')) {
      expect(new URLSearchParams(path.split('?')[1]).get('head')).toBe(`enthouan:${branch}`);
      return current.merged ? [] : [current];
    }
    if (path.startsWith('actions/workflows/')) {
      const params = new URLSearchParams(path.split('?')[1]);
      expect(params.get('event')).toBe('pull_request');
      expect(params.get('head_sha')).toBe(sha);
      expect(params.get('branch')).toBe(branch);
      const found = path.startsWith('actions/workflows/ci.yml/') ? runs : [policy];
      return { total_count: found.length, workflow_runs: found };
    }
    if (path === 'actions/runs/11/attempts/2/jobs?per_page=100')
      return { total_count: 2, jobs: checks };
    if (path === 'actions/runs/12/attempts/3/jobs?per_page=100')
      return { total_count: 1, jobs: [decision] };
    if (path === 'branches/main') return main;
    if (path === `git/trees/${base}?recursive=1`) return trustedTree;
    if (path === `git/trees/${sha}?recursive=1`) return headTree;
    if (path === `commits/${sha}`) return commit;
    if (path === 'graphql')
      return {
        data: {
          repository: {
            pullRequest: {
              headRefOid: sha,
              baseRefOid: base,
              reviewThreads: threads,
            },
          },
        },
      };
    if (path === 'pulls/181') return structuredClone(current);
    if (path === 'pulls/181/merge') {
      expect(body).toEqual({ sha, merge_method: 'squash' });
      if (current.merged) throw Error('HTTP 405');
      const result = merge();
      current.merged = result.merged;
      return result;
    }
    throw Error(path);
  }
  const api = vi.fn((path: string, body?: object) => Promise.resolve(respond(path, body)));
  const trigger = (workflow_run = ci) =>
    mergeDependabot({ action: 'completed', repository, workflow_run: { ...workflow_run } }, api);
  return {
    api,
    trigger,
    ci,
    policy,
    runs,
    checks,
    decision,
    step,
    current,
    trustedTree,
    headTree,
    commit,
    main,
    threads,
    merge,
  };
}

describe('Dependabot protected squash', () => {
  it.each(['ci', 'policy'] as const)(
    'waits for %s to complete and returns only the actual squash once',
    async (last) => {
      const f = fixture();
      const early = last === 'ci' ? f.policy : f.ci;
      f[last].status = 'in_progress';
      await expect(f.trigger(early)).resolves.toBeNull();
      f[last].status = 'completed';
      await expect(f.trigger(f[last])).resolves.toBe(squash);
      await expect(f.trigger(early)).resolves.toBeNull();
      expect(f.merge).toHaveBeenCalledOnce();
    },
  );

  it('allows only one merge even if both completion events race', async () => {
    const f = fixture();
    // Even if both readers saw an open PR, only the successful PUT can dispatch.
    const results = await Promise.allSettled([f.trigger(f.ci), f.trigger(f.policy)]);
    expect(results).toContainEqual({ status: 'fulfilled', value: squash });
    expect(results).toContainEqual({ status: 'rejected', reason: new Error('HTTP 405') });
    expect(f.merge).toHaveBeenCalledOnce();
  });

  it.each(['ci', 'policy'] as const)(
    'binds the %s completion to its own canonical workflow, run and attempt',
    async (key) => {
      const f = fixture();
      const run = f[key];
      const other = key === 'ci' ? f.policy : f.ci;
      for (const change of [
        { event: 'pull_request_target' },
        { path: other.path },
        { workflow_id: other.workflow_id },
        { id: other.id },
        { run_attempt: run.run_attempt - 1 },
      ]) {
        await expect(f.trigger({ ...run, ...change })).resolves.toBeNull();
      }
      expect(f.merge).not.toHaveBeenCalled();
      await expect(f.trigger(run)).resolves.toBe(squash);
    },
  );

  it.each(['ci', 'policy'] as const)(
    'refuses a changed policy even with successful eligibility and %s results',
    async (key) => {
      const f = fixture();
      f.headTree.tree[0]!.sha = 'e'.repeat(40);
      await expect(f.trigger(f[key])).resolves.toBeNull();
      expect(f.api).toHaveBeenCalledWith(`git/trees/${base}?recursive=1`);
      expect(f.api).toHaveBeenCalledWith(`git/trees/${sha}?recursive=1`);
      expect(f.api.mock.calls.some(([path]) => path.startsWith('actions/'))).toBe(false);
      expect(f.merge).not.toHaveBeenCalled();
    },
  );

  it.each(['trustedTree', 'headTree'] as const)(
    'rejects missing, truncated, ambiguous or non-file policy entries in %s',
    async (tree) => {
      const f = fixture();
      const data = f[tree];
      const [entry] = data.tree;
      data.truncated = true;
      await expect(f.trigger()).resolves.toBeNull();
      data.truncated = false;
      for (const entries of [
        [],
        [entry!, entry!],
        [{ ...entry!, path: f.ci.path }],
        [{ ...entry!, mode: '120000' }],
        [{ ...entry!, type: 'tree' }],
        [{ ...entry!, sha: 'bad' }],
      ]) {
        data.tree = entries;
        await expect(f.trigger()).resolves.toBeNull();
      }
      expect(f.merge).not.toHaveBeenCalled();
    },
  );

  it.each([
    { event: 'push' },
    { path: '.github/workflows/other.yml' },
    { actor: { login: 'other' } },
    { head_repository: { full_name: 'fork/repo' } },
    { repository: { full_name: 'fork/repo' } },
    { conclusion: 'failure' },
    { head_branch: 'topic' },
    { head_sha: 'main' },
    { id: 999 },
    { run_attempt: 1 },
  ])('ignores a forged or stale completion %j', async (change) => {
    const f = fixture();
    await expect(f.trigger({ ...f.ci, ...change })).resolves.toBeNull();
    expect(f.merge).not.toHaveBeenCalled();
  });

  it.each([
    [
      'updated head',
      (f) => {
        f.current.head.sha = squash;
      },
    ],
    [
      'fork',
      (f) => {
        f.current.head.repo = { full_name: 'other/repo' };
      },
    ],
    [
      'human author',
      (f) => {
        f.current.user = { login: 'other' };
      },
    ],
    [
      'draft',
      (f) => {
        f.current.draft = true;
      },
    ],
    [
      'wrong target',
      (f) => {
        f.current.base.ref = 'topic';
      },
    ],
    [
      'stale base',
      (f) => {
        f.main.commit.sha = squash;
      },
    ],
    [
      'unprotected main',
      (f) => {
        f.main.protected = false;
      },
    ],
    [
      'extra commits',
      (f) => {
        f.current.commits = 2;
      },
    ],
    [
      'unsigned head',
      (f) => {
        f.commit.commit.verification.verified = false;
      },
    ],
    [
      'different parent',
      (f) => {
        f.commit.parents = [{ sha: squash }];
      },
    ],
    [
      'unresolved conversation',
      (f) => {
        f.threads.nodes[0]!.isResolved = false;
      },
    ],
    [
      'incomplete thread results',
      (f) => {
        f.threads.pageInfo.hasNextPage = true;
      },
    ],
    [
      'blocked merge',
      (f) => {
        f.current.mergeable_state = 'blocked';
      },
    ],
    [
      'unknown mergeability',
      (f) => {
        f.current.mergeable = false;
      },
    ],
    [
      'policy skipped',
      (f) => {
        f.step.conclusion = 'skipped';
      },
    ],
    [
      'wrong PR policy',
      (f) => {
        f.decision.name = `Dependabot 13 at ${sha}`;
      },
    ],
    [
      'wrong policy head',
      (f) => {
        f.policy.head_sha = squash;
      },
    ],
    [
      'wrong policy workflow',
      (f) => {
        f.policy.path = f.ci.path;
      },
    ],
    [
      'stale CI attempt',
      (f) => {
        f.checks[0]!.run_attempt = 1;
      },
    ],
    [
      'stale docker SHA',
      (f) => {
        f.checks[1]!.head_sha = base;
      },
    ],
    [
      'duplicate check, missing docker',
      (f) => {
        f.checks[1]!.name = 'check';
      },
    ],
    [
      'failed check',
      (f) => {
        f.checks[0]!.conclusion = 'failure';
      },
    ],
    [
      'skipped docker',
      (f) => {
        f.checks[1]!.conclusion = 'skipped';
      },
    ],
    [
      'unfinished docker',
      (f) => {
        f.checks[1]!.status = 'in_progress';
      },
    ],
    [
      'newer failing CI',
      (f) => {
        f.runs.push({ ...f.ci, id: 21, run_number: 16, conclusion: 'failure' });
      },
    ],
  ] satisfies [string, (f: ReturnType<typeof fixture>) => void][])(
    'blocks %s',
    async (_, change) => {
      const f = fixture();
      change(f);
      await expect(f.trigger()).resolves.toBeNull();
      expect(f.merge).not.toHaveBeenCalled();
    },
  );

  it('requires any available CI association to match the candidate PR and head', async () => {
    const f = fixture();
    f.ci.pull_requests = [{ number: 182, head: { sha }, base: { ref: 'main' } }];
    await expect(f.trigger()).resolves.toBeNull();
    f.ci.pull_requests = [{ number: 181, head: { sha: base }, base: { ref: 'main' } }];
    await expect(f.trigger()).resolves.toBeNull();
    f.ci.pull_requests = [{ number: 181, head: { sha }, base: { ref: 'main' } }];
    await expect(f.trigger()).resolves.toBe(squash);
  });

  it('stops on incomplete job data, protected merge rejection or ambiguous response', async () => {
    const incomplete = fixture();
    incomplete.checks.pop();
    await expect(incomplete.trigger()).rejects.toThrow('Incomplete');
    expect(incomplete.merge).not.toHaveBeenCalled();
    for (const result of [
      { merged: false, sha: squash },
      { merged: true, sha: 'short' },
      { merged: true, sha },
    ]) {
      const f = fixture();
      f.merge.mockReturnValue(result);
      await expect(f.trigger()).rejects.toThrow('did not confirm');
    }
    const stale = fixture();
    stale.merge.mockImplementation(() => {
      throw Error('HTTP 409');
    });
    await expect(stale.trigger()).rejects.toThrow('409');
    expect(stale.merge).toHaveBeenCalledOnce();
  });
});

interface Job {
  if: string;
  permissions: object;
  concurrency: object;
  steps: { name?: string; run: string; uses?: string; with?: object; id?: string; if?: string }[];
}
function workflow(file: string) {
  return parse(
    readFileSync(new URL(`../.github/workflows/${file}.yml`, import.meta.url), 'utf8'),
  ) as {
    on: object;
    permissions: object;
    jobs: Record<string, Job>;
  };
}
describe('Dependabot workflow boundaries', () => {
  const policy = workflow('dependabot-policy');
  const automation = workflow('dependabot-auto-merge');
  const merge = automation.jobs['merge']!;
  const dispatch = automation.jobs['dispatch']!;
  it('uses only trusted code, scoped tokens and the real PR event for verified metadata', () => {
    expect(policy.on).toEqual({
      pull_request: {
        branches: ['main'],
        types: ['opened', 'synchronize', 'reopened', 'ready_for_review'],
      },
    });
    expect(policy.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(policy.jobs['policy']?.steps[0]?.uses).toMatch(
      /^dependabot\/fetch-metadata@[a-f0-9]{40}$/,
    );
    expect(JSON.stringify(policy)).not.toMatch(
      /checkout|skip-verification|skip-commit-verification/,
    );
    expect(automation.on).toEqual({
      workflow_run: {
        workflows: ['ci', 'Dependabot Policy'],
        branches: ['dependabot/**'],
        types: ['completed'],
      },
    });
    expect(merge.if).toContain("github.event.workflow_run.event == 'pull_request'");
    expect(JSON.stringify(automation)).not.toContain('pull_request_target');
    expect(automation.permissions).toEqual({});
    expect(merge.permissions).toEqual({
      contents: 'write',
      'pull-requests': 'read',
      actions: 'read',
    });
    expect(merge.concurrency).toEqual({
      group: 'dependabot-merge-${{ github.event.workflow_run.head_sha }}',
      'cancel-in-progress': false,
    });
    expect(merge.steps[0]?.with).toEqual({
      ref: '${{ github.sha }}',
      'persist-credentials': false,
    });
    expect(JSON.stringify(automation)).not.toMatch(
      /download-artifact|pnpm|--auto|--admin|secrets\./,
    );
    expect(dispatch.permissions).toEqual({ actions: 'write' });
    expect(dispatch.if).toBe("needs.merge.outputs.revision != ''");
  });

  it('applies the policy to every member of grouped verified updates', () => {
    const script = policy.jobs['policy']!.steps.find((step) => step.id === 'policy')!.run;
    const update = (packageEcosystem: string, level: string) => ({
      packageEcosystem,
      updateType: 'version-update:semver-' + level,
    });
    const check = (...updates: object[]) => {
      const directory = mkdtempSync(join(tmpdir(), 'dependabot-policy-'));
      const output = join(directory, 'output');
      try {
        const result = spawnSync('bash', ['-c', script], {
          env: {
            PATH: process.env['PATH'],
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: '/dev/null',
            UPDATES: JSON.stringify(updates),
          },
          encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
        return readFileSync(output, 'utf8').trim();
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    };
    for (const name of ['npm', 'npm_and_yarn', 'github-actions', 'github_actions', 'docker'])
      expect(check(update(name, 'minor'), update(name, 'patch'))).toBe('allowed=true');
    for (const denied of [
      update('docker', 'major'),
      update('npm', 'unknown'),
      update('pip', 'patch'),
      {},
    ])
      expect(check(update('npm', 'patch'), denied)).toBe('allowed=false');
    expect(check()).toBe('allowed=false');
  });

  it('dispatches only the full squash on main and surfaces failures without retry', () => {
    const script = dispatch.steps[0]!.run;
    const send = (revision: string, exit: number) =>
      spawnSync(
        'bash',
        ['-c', `gh() { echo "$*" >&2; echo '{"html_url":"run-url"}'; return ${exit}; }\n${script}`],
        {
          env: {
            PATH: process.env['PATH'],
            GITHUB_REPOSITORY: repository.full_name,
            GITHUB_STEP_SUMMARY: '/dev/null',
            REVISION: revision,
          },
          encoding: 'utf8',
        },
      );
    const sent = send(squash, 0);
    expect(sent.status).toBe(0);
    expect(sent.stderr).toContain(
      `repos/${repository.full_name}/actions/workflows/release.yml/dispatches -f ref=main -f inputs[revision]=${squash}`,
    );
    expect(send(squash, 1).status).not.toBe(0);
    expect(send('main', 0).stderr).toBe('');
    expect(send('main', 0).status).not.toBe(0);
  });
});
