// Run only from the default branch. All evidence comes from GitHub, never the PR workspace.
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { object, repository, revisionPattern } from './mcp-registry.ts';

const bot = 'dependabot[bot]';
const ci = 'ci.yml';
const policy = 'dependabot-policy.yml';
type Api = (path: string, body?: object) => Promise<unknown>;

async function github(path: string, body?: object): Promise<unknown> {
  const graphql = path === 'graphql';
  const url = graphql ? path : `repos/${repository}/${path}`;
  const response = await fetch(`https://api.github.com/${url}`, {
    method: graphql ? 'POST' : body ? 'PUT' : 'GET',
    headers: {
      Authorization: `Bearer ${process.env['GH_TOKEN']}`,
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2026-03-10',
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 200, `GitHub ${path} returned HTTP ${response.status}`);
  return response.json();
}

function successful(item: Record<string, unknown>) {
  return item['status'] === 'completed' && item['conclusion'] === 'success';
}

function completeList(value: unknown, key: string) {
  const result = object(value);
  const items = result[key];
  assert(
    Array.isArray(items) && items.length === result['total_count'],
    'Incomplete Actions results',
  );
  return items.map(object);
}

function matchesRun(run: Record<string, unknown>, workflow: string, sha: string, branch: string) {
  return (
    successful(run) &&
    run['path'] === `.github/workflows/${workflow}` &&
    run['event'] === 'pull_request' &&
    run['head_sha'] === sha &&
    run['head_branch'] === branch &&
    object(run['head_repository'])['full_name'] === repository &&
    object(run['repository'])['full_name'] === repository &&
    object(run['actor'])['login'] === bot
  );
}

// Do not filter for success in the API. A queued or failed run supersedes an older green one.
async function passed(
  api: Api,
  workflow: string,
  trigger: Record<string, unknown>,
  sha: string,
  branch: string,
  number: number,
) {
  const query = new URLSearchParams({
    event: 'pull_request',
    head_sha: sha,
    branch,
    per_page: '100',
  });
  const runs = completeList(
    await api(`actions/workflows/${workflow}/runs?${query.toString()}`),
    'workflow_runs',
  );
  const [run] = runs.sort((a, b) => Number(b['run_number']) - Number(a['run_number']));
  if (!run || !matchesRun(run, workflow, sha, branch)) return false;
  const associated = run['pull_requests'];
  if (!Array.isArray(associated)) return false;
  if (associated.length) {
    const pr = object(associated[0]);
    if (
      associated.length !== 1 ||
      pr['number'] !== number ||
      object(pr['head'])['sha'] !== sha ||
      object(pr['base'])['ref'] !== 'main'
    )
      return false;
  }
  const { id, run_attempt: attempt, workflow_id: workflowId } = run;
  assert(
    typeof workflowId === 'number' &&
      Number.isSafeInteger(workflowId) &&
      workflowId > 0 &&
      typeof id === 'number' &&
      Number.isSafeInteger(id) &&
      id > 0 &&
      typeof attempt === 'number' &&
      Number.isSafeInteger(attempt) &&
      attempt > 0,
  );
  // Both runs are pull_request events. Only the triggering workflow must
  // match the completion's workflow ID, run ID and attempt.
  if (
    trigger['path'] === run['path'] &&
    (workflowId !== trigger['workflow_id'] ||
      id !== trigger['id'] ||
      attempt !== trigger['run_attempt'])
  )
    return false;

  const jobs = completeList(
    await api(`actions/runs/${id}/attempts/${attempt}/jobs?per_page=100`),
    'jobs',
  );
  const passedJob = (name: string) => {
    const found = jobs.filter((job) => job['name'] === name);
    const job = found[0];
    return found.length === 1 &&
      job?.['head_sha'] === sha &&
      job['run_id'] === id &&
      job['run_attempt'] === attempt &&
      successful(job)
      ? job
      : undefined;
  };
  if (workflow === ci) return !!passedJob('check') && !!passedJob('docker');
  const steps = passedJob(`Dependabot ${number} at ${sha}`)?.['steps'];
  return (
    Array.isArray(steps) &&
    steps
      .map(object)
      .some((step) => step['name'] === 'Eligible for automatic merge' && successful(step))
  );
}

// pull_request executes the PR's workflow. Compare Git objects without
// checking out the head or following a symlink to different policy code.
async function policyBlob(api: Api, revision: string): Promise<string | null> {
  const result = object(await api(`git/trees/${revision}?recursive=1`));
  const tree = result['tree'];
  if (result['truncated'] !== false || !Array.isArray(tree)) return null;
  const entries = tree
    .map(object)
    .filter((entry) => entry['path'] === `.github/workflows/${policy}`);
  const entry = entries[0];
  if (entries.length !== 1 || entry?.['type'] !== 'blob' || entry['mode'] !== '100644') return null;
  const blob = entry['sha'];
  return typeof blob === 'string' && revisionPattern.test(blob) ? blob : null;
}

async function resolved(api: Api, number: number, sha: string, base: string) {
  const response = object(
    await api('graphql', {
      query: `query($number: Int!) {
      repository(owner: "enthouan", name: "simplelogin-mcp") {
        pullRequest(number: $number) {
          headRefOid baseRefOid
          reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
        }
      }
    }`,
      variables: { number },
    }),
  );
  assert(!response['errors'], 'Could not verify conversation resolution');
  const pr = object(object(object(response['data'])['repository'])['pullRequest']);
  const threads = object(pr['reviewThreads']);
  const nodes = threads['nodes'];
  return (
    pr['headRefOid'] === sha &&
    pr['baseRefOid'] === base &&
    object(threads['pageInfo'])['hasNextPage'] === false &&
    Array.isArray(nodes) &&
    nodes.every((node) => object(node)['isResolved'] === true)
  );
}

export async function mergeDependabot(event: unknown, api: Api): Promise<string | null> {
  const payload = object(event);
  const trigger = object(payload['workflow_run']);
  const { head_sha: sha, head_branch: branch } = trigger;
  if (
    payload['action'] !== 'completed' ||
    object(payload['repository'])['full_name'] !== repository ||
    typeof sha !== 'string' ||
    !revisionPattern.test(sha) ||
    typeof branch !== 'string' ||
    !branch.startsWith('dependabot/') ||
    ![ci, policy].some((workflow) => matchesRun(trigger, workflow, sha, branch))
  )
    return null;

  // The workflow_run pull_requests array can be empty. Require an unambiguous live PR.
  const query = new URLSearchParams({ state: 'open', base: 'main', head: `enthouan:${branch}` });
  const candidates = await api(`pulls?${query.toString()}`);
  if (!Array.isArray(candidates) || candidates.length !== 1) return null;
  const number = object(candidates[0])['number'];
  assert(typeof number === 'number' && Number.isSafeInteger(number) && number > 0);

  const main = object(await api('branches/main'));
  const base = object(main['commit'])['sha'];
  if (main['protected'] !== true || typeof base !== 'string' || !revisionPattern.test(base))
    return null;
  const commit = object(await api(`commits/${sha}`));
  const parents = commit['parents'];
  if (
    commit['sha'] !== sha ||
    object(commit['author'])['login'] !== bot ||
    object(object(commit['commit'])['verification'])['verified'] !== true ||
    !Array.isArray(parents) ||
    parents.length !== 1 ||
    object(parents[0])['sha'] !== base
  )
    return null;

  const trusted = await policyBlob(api, base);
  if (!trusted || (await policyBlob(api, sha)) !== trusted) return null;
  if (
    !(await passed(api, policy, trigger, sha, branch, number)) ||
    !(await passed(api, ci, trigger, sha, branch, number)) ||
    !(await resolved(api, number, sha, base))
  )
    return null;

  const pr = object(await api(`pulls/${number}`));
  const head = object(pr['head']);
  const target = object(pr['base']);
  if (
    pr['number'] !== number ||
    pr['state'] !== 'open' ||
    pr['merged'] !== false ||
    pr['draft'] !== false ||
    object(pr['user'])['login'] !== bot ||
    head['sha'] !== sha ||
    head['ref'] !== branch ||
    object(head['repo'])['full_name'] !== repository ||
    target['ref'] !== 'main' ||
    target['sha'] !== base ||
    object(target['repo'])['full_name'] !== repository ||
    pr['commits'] !== 1 ||
    pr['mergeable'] !== true ||
    pr['mergeable_state'] !== 'clean'
  )
    return null;

  // GitHub rechecks the expected head and normal protection rules atomically at merge.
  const result = object(await api(`pulls/${number}/merge`, { sha, merge_method: 'squash' }));
  const revision = result['sha'];
  assert(
    result['merged'] === true &&
      typeof revision === 'string' &&
      revisionPattern.test(revision) &&
      revision !== sha,
    'GitHub did not confirm a squash commit',
  );
  return revision;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const env = process.env;
  assert(
    env['GITHUB_EVENT_NAME'] === 'workflow_run' &&
      env['GITHUB_REPOSITORY'] === repository &&
      env['GITHUB_REF'] === 'refs/heads/main' &&
      env['GITHUB_REF_PROTECTED'] === 'true' &&
      env['GITHUB_WORKFLOW_REF'] ===
        `${repository}/.github/workflows/dependabot-auto-merge.yml@refs/heads/main`,
  );
  const revision = await mergeDependabot(
    JSON.parse(readFileSync(env['GITHUB_EVENT_PATH']!, 'utf8')),
    github,
  );
  if (revision) appendFileSync(env['GITHUB_OUTPUT']!, `revision=${revision}\n`);
  appendFileSync(
    env['GITHUB_STEP_SUMMARY']!,
    revision
      ? `Squashed as ${revision}.\n`
      : 'No merge. Check current PR eligibility, policy, CI attempts and branch protections.\n',
  );
}
