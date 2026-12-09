// Exact tags are written by the serialized Docker Hub publish job. Recovery executes code from main.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  digestPattern,
  object,
  repository,
  revisionPattern,
  validateReleaseMetadata,
  validateReleaseSource,
  versionPattern,
} from './mcp-registry.ts';
import {
  type Identity,
  MissingContent,
  PublicRegistry,
  confirmTag,
  requirePublicHub,
} from './dockerhub-registry.ts';

const source = `ghcr.io/${repository}`;
const destination = `docker.io/${repository}`;
type Git = (args: string[]) => string;
export const git: Git = (args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    timeout: 60_000,
    env: { PATH: process.env['PATH'], HOME: process.env['HOME'], GIT_TERMINAL_PROMPT: '0' },
  }).trimEnd();

function releaseMetadata(version: string, revision: string, run: Git) {
  const file = (path: string): unknown => JSON.parse(run(['show', `${revision}:${path}`]));
  return validateReleaseMetadata(
    file('server.json'),
    object(file('package.json'))['version'],
    version,
  );
}

export function selectedRelease(env: NodeJS.ProcessEnv, run: Git): Identity {
  const tag = env['RELEASE_TAG'] ?? '';
  const version = tag.slice(1);
  const revision = env['RELEASE_COMMIT'] ?? '';
  const digest = env['RELEASE_IMAGE_DIGEST'] ?? '';
  assert(
    env['GITHUB_ACTIONS'] === 'true' && env['GITHUB_REPOSITORY'] === repository,
    'Expected upstream repository',
  );
  assert(
    tag.startsWith('v') &&
      versionPattern.test(version) &&
      revisionPattern.test(revision) &&
      digestPattern.test(digest),
    'Invalid release tag, revision or digest',
  );
  const ref = `refs/tags/${tag}`;
  if (env['GITHUB_EVENT_NAME'] === 'push') {
    assert(env['GITHUB_REF'] === ref, 'Unexpected push ref');
    assert(
      env['GITHUB_WORKFLOW_REF'] === `${repository}/.github/workflows/release.yml@${ref}`,
      'Only the release workflow can supply Docker job outputs',
    );
    assert(
      validateReleaseSource(env, (_, args) => run(args)) === revision,
      'Docker job revision differs from release',
    );
  } else {
    assert(
      env['GITHUB_EVENT_NAME'] === 'workflow_dispatch' && env['GITHUB_REF'] === 'refs/heads/main',
      'Recovery must run from main',
    );
    assert(
      env['GITHUB_WORKFLOW_REF'] ===
        `${repository}/.github/workflows/dockerhub.yml@refs/heads/main`,
      'Unexpected recovery workflow',
    );
    assert(
      revisionPattern.test(env['GITHUB_SHA'] ?? '') &&
        run(['rev-parse', 'HEAD']) === env['GITHUB_SHA'],
      'Recovery implementation differs from event',
    );
    run(['merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main']);
    assert(
      run(['cat-file', '-t', ref]) === 'tag' && run(['rev-parse', `${ref}^{commit}`]) === revision,
      'Recovery release tag differs from selected commit',
    );
    run(['merge-base', '--is-ancestor', revision, 'refs/remotes/origin/main']);
  }
  releaseMetadata(version, revision, run);
  return { version, revision, digest };
}

export function verifiedPreviewTagObject(
  version: string,
  env: NodeJS.ProcessEnv,
  run: Git,
): string {
  const expected = env['PREVIEW_TAG_OBJECT'];
  assert(expected && revisionPattern.test(expected), 'Missing or invalid previewed tag object');
  assert.equal(
    run(['rev-parse', `refs/tags/v${version}`]),
    expected,
    'Checkout tag object differs from preview',
  );
  return expected;
}

// Fetch both refs together so the write is tied to the previewed annotated tag on main.
export function verifyRemoteRelease(selected: Identity, tagObject: string, run: Git): void {
  const tag = `v${selected.version}`;
  const remoteTag = `refs/dockerhub/tags/${tag}`;
  run([
    'fetch',
    '--atomic',
    '--no-tags',
    'origin',
    '+refs/heads/main:refs/remotes/origin/main',
    `+refs/tags/${tag}:${remoteTag}`,
  ]);
  assert.equal(run(['rev-parse', remoteTag]), tagObject, 'Selected annotated tag object changed');
  assert.equal(run(['cat-file', '-t', remoteTag]), 'tag', 'Selected ref must be annotated');
  assert.equal(
    run(['rev-parse', `${remoteTag}^{commit}`]),
    selected.revision,
    'Selected remote release commit changed',
  );
  run(['merge-base', '--is-ancestor', selected.revision, 'refs/remotes/origin/main']);
}

interface Dependencies {
  checkSource: () => void | Promise<void>;
  tag: (tag: string) => Promise<Identity | null>;
  verify: () => Promise<unknown>;
}
interface Plan {
  action: 'copy' | 'repair' | 'verified';
  previous: Identity | null;
  detail: string;
}

export async function planTag(tag: string, selected: Identity, deps: Dependencies): Promise<Plan> {
  assert(
    versionPattern.test(tag) && tag === selected.version,
    'Expected the selected exact Docker Hub tag',
  );
  await deps.checkSource();
  const previous = await deps.tag(tag);
  if (previous === null) return { action: 'copy', previous, detail: 'tag is absent' };
  assert.equal(previous.digest, selected.digest, `Immutable conflict at ${destination}:${tag}`);
  assert.deepEqual(previous, selected, 'Tag identity mismatch');
  try {
    await deps.verify();
    return { action: 'verified', previous, detail: 'complete graph verified' };
  } catch (error) {
    if (!(error instanceof MissingContent)) throw error;
    return { action: 'repair', previous, detail: error.message };
  }
}

type Copy = (tag: string) => boolean | Promise<boolean>;

export async function publishTag(
  tag: string,
  selected: Identity,
  deps: Dependencies,
  copy: Copy,
  report: (line: string) => void,
  wait?: (ms: number) => Promise<void>,
) {
  const plan = await planTag(tag, selected, deps);
  report(
    `${destination}:${tag} — ${plan.action} (${plan.detail}). Prior digest: ${plan.previous?.digest ?? 'absent'}.`,
  );
  if (plan.action === 'verified') return;
  // A partial graph check may have taken time. Recheck the source and the observed tag
  // immediately before writing, while this job holds the Docker Hub concurrency lock.
  await deps.checkSource();
  assert.deepEqual(
    await deps.tag(tag),
    plan.previous,
    'Destination changed before write. Inspect the destination and retry the Docker Hub copy.',
  );
  const confirmedResponse = await copy(tag);
  await confirmTag(tag, selected.digest, plan.previous?.digest ?? null, {
    read: async () => {
      const observed = await deps.tag(tag);
      if (observed?.digest === selected.digest)
        assert.deepEqual(observed, selected, `Conflicting read-back for ${tag}`);
      return observed?.digest ?? null;
    },
    verify: deps.verify,
    wait,
  });
  report(
    `${tag} ${confirmedResponse ? 'copied' : 'verified after an uncertain copy response'} at ${selected.digest}; all referenced content verified anonymously.`,
  );
}

type Regctl = (args: string[], env: NodeJS.ProcessEnv, input?: string) => boolean;
const regctl: Regctl = (args, env, input) => {
  const result = spawnSync('regctl', args, {
    env,
    input,
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 10 * 60_000,
  });
  return !result.error && result.status === 0;
};

export async function copyImage(
  selected: Identity,
  tag: string,
  env: NodeJS.ProcessEnv,
  run: Regctl = regctl,
  beforeCopy?: () => Promise<void>,
): Promise<boolean> {
  assert(
    digestPattern.test(selected.digest) &&
      revisionPattern.test(selected.revision) &&
      (versionPattern.test(tag) || tag === 'latest') &&
      tag === selected.version,
    'Invalid copy reference',
  );
  assert(
    env['DOCKERHUB_CONFIRMED_REPOSITORY'] === destination,
    `Set DOCKERHUB_CONFIRMED_REPOSITORY=${destination} in the dockerhub environment after confirming ownership`,
  );
  const user = env['DOCKERHUB_USERNAME'];
  const token = env['DOCKERHUB_TOKEN'];
  assert(
    user && token,
    'Provision DOCKERHUB_USERNAME and DOCKERHUB_TOKEN in the dockerhub environment',
  );
  const dir = mkdtempSync(join(env['DOCKERHUB_TEMP'] ?? tmpdir(), 'simplelogin-dockerhub-auth-'));
  // regctl never inherits the runner's home, Docker config, publishing secret env, or helpers.
  const isolated = {
    PATH: env['PATH'],
    HOME: dir,
    DOCKER_CONFIG: dir,
    REGCTL_CONFIG: join(dir, 'regctl.json'),
  };
  try {
    assert(
      run(['config', 'set', '--docker-cred=false', '--docker-cert=false'], isolated),
      'regctl isolation failed',
    );
    assert(
      run(['registry', 'login', 'docker.io', '--user', user, '--pass-stdin'], isolated, token),
      'Docker Hub publisher login failed',
    );
    await beforeCopy?.();
    return run(
      [
        'image',
        'copy',
        '--force-recursive',
        `${source}@${selected.digest}`,
        `${destination}:${tag}`,
      ],
      isolated,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function summary(line: string) {
  process.stdout.write(`${line}\n`);
  if (process.env['GITHUB_STEP_SUMMARY'])
    appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `${line}\n\n`);
}

export async function reportGraph(
  registry: Pick<PublicRegistry, 'host' | 'verify'>,
  selected: Identity,
  report = summary,
) {
  const platforms = await registry.verify(selected);
  report(
    `${registry.host}/${repository}@${selected.digest}: linux/amd64 ${platforms['amd64']}, linux/arm64 ${platforms['arm64']}. Configs, layers, max provenance and SPDX subjects verified.`,
  );
}

async function main() {
  const mode = process.argv[2];
  assert(mode === 'preview' || mode === 'exact', 'Invalid exact-version Docker Hub operation');
  const selected = selectedRelease(process.env, git);
  const tagObject =
    mode === 'preview'
      ? git(['rev-parse', `refs/tags/v${selected.version}`])
      : verifiedPreviewTagObject(selected.version, process.env, git);
  const hub = new PublicRegistry('docker.io');
  const ghcr = new PublicRegistry('ghcr.io');
  const deps: Dependencies = {
    checkSource: async () => {
      verifyRemoteRelease(selected, tagObject, git);
      assert.deepEqual(
        await ghcr.tag(selected.version),
        selected,
        'Selected digest differs from the public GHCR release tag',
      );
    },
    tag: (tag) => hub.tag(tag),
    verify: () => reportGraph(hub, selected),
  };
  summary(
    `v${selected.version} at ${selected.revision}. Workflow ${process.env['GITHUB_WORKFLOW_REF']} (implementation ${git(['rev-parse', 'HEAD'])}); run ${process.env['GITHUB_RUN_ID']}, attempt ${process.env['GITHUB_RUN_ATTEMPT']}. Working directory: ${process.cwd()}.`,
  );
  await requirePublicHub();
  if (mode === 'preview') {
    const plan = await planTag(selected.version, selected, deps);
    await reportGraph(ghcr, selected);
    summary(
      `Copy source ${source}@${selected.digest}. Verify the exact tag and the entire anonymous graph, then verify native offline discovery.`,
    );
    summary(
      `${destination}:${selected.version} — ${plan.action}: ${plan.detail}. Current digest: ${plan.previous?.digest ?? 'absent'}.`,
    );
    const output = process.env['GITHUB_OUTPUT'];
    assert(output, 'Missing preview step output file');
    appendFileSync(output, `tag-object=${tagObject}\n`);
    summary(`Previewed annotated tag object: ${tagObject}.`);
  } else {
    await publishTag(
      selected.version,
      selected,
      deps,
      (tag) => copyImage(selected, tag, process.env),
      summary,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    summary(
      `Docker Hub publication workflow failed. ${error instanceof Error ? error.message : 'Unknown error'}. See docs/dockerhub.md for recovery.`,
    );
    process.exitCode = 1;
  });
}
