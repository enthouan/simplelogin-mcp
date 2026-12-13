import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  type Identity,
  MissingContent,
  PublicRegistry,
  confirmTag,
  requirePublicHub,
  runNumberPattern,
} from './dockerhub-registry.ts';
import { copyImage, git, reportGraph, summary } from './dockerhub.ts';
import { digestPattern, object, repository, revisionPattern } from './mcp-registry.ts';

const mainRef = 'refs/heads/main';
const trackingRef = 'refs/remotes/origin/main';
const image = `ghcr.io/${repository}`;
type Git = typeof git;

export function mainRevision(env: NodeJS.ProcessEnv, run: Git) {
  const revision = env['RELEASE_COMMIT'] ?? '';
  const eventSha = env['GITHUB_SHA'] ?? '';
  const event = env['GITHUB_EVENT_NAME'];
  assert(
    env['GITHUB_ACTIONS'] === 'true' &&
      env['GITHUB_REPOSITORY'] === repository &&
      env['GITHUB_REF'] === mainRef &&
      env['GITHUB_REF_PROTECTED'] === 'true' &&
      env['GITHUB_WORKFLOW_REF'] === `${repository}/.github/workflows/release.yml@${mainRef}` &&
      revisionPattern.test(eventSha) &&
      revisionPattern.test(revision) &&
      ((event === 'push' && revision === eventSha) ||
        (event === 'workflow_dispatch' && env['DISPATCH_REVISION'] === revision)) &&
      run(['rev-parse', 'HEAD']) === eventSha,
    'Expected the upstream release workflow on the checked-out protected main commit',
  );
  run(['fetch', '--no-tags', 'origin', `+${mainRef}:${trackingRef}`]);
  run(['merge-base', '--is-ancestor', eventSha, trackingRef]);
  assert(
    run(['rev-list', '--first-parent', eventSha]).split('\n').includes(revision),
    'Expected a commit on the first-parent history of protected main',
  );
  return revision;
}

function selectMain(env: NodeJS.ProcessEnv, run: Git) {
  const revision = mainRevision(env, run);
  const digest = env['RELEASE_IMAGE_DIGEST'] ?? '';
  const runNumber = env['BUILD_NUMBER'] ?? '';
  const runId = env['BUILD_ID'] ?? '';
  assert(
    digestPattern.test(digest) && runNumberPattern.test(runNumber) && runNumberPattern.test(runId),
    'Invalid main build digest or workflow run',
  );
  return { selected: { version: 'latest', revision, digest }, runNumber, runId };
}

type Source = Pick<PublicRegistry, 'mainIndex' | 'latestDigest'>;
type WriterSource = Source & Pick<PublicRegistry, 'mainTag'>;
type GraphReader = Pick<PublicRegistry, 'host' | 'verify'>;
type Build = ReturnType<typeof selectMain>;

// A registry annotation alone cannot establish which Actions run built these bytes.
// Use the original builder step, including when a later Hub step failed or awaits review.
export async function prepareMain(
  env: NodeJS.ProcessEnv,
  run: Git,
  source: WriterSource,
  read: (path: string) => Promise<unknown>,
): Promise<Build | { buildTag: string }> {
  const revision = mainRevision(env, run);
  // A stable release may have taken ownership of the convenience SHA alias.
  const latest = await source.mainIndex('latest');
  let prior = latest;
  if (prior?.revision !== revision) {
    const { tag, index } = await source.mainTag(revision);
    if (!index) return { buildTag: `${image}:${tag}` };
    prior = index;
  }
  const { runId, runNumber, digest } = prior;
  assert(
    prior.revision === revision &&
      prior.version === 'latest' &&
      digestPattern.test(digest) &&
      runId &&
      runNumberPattern.test(runId) &&
      runNumber &&
      runNumberPattern.test(runNumber),
    'Missing or conflicting original main build identity',
  );
  const original = object(await read(runId));
  const head = original['head_sha'];
  assert(
    String(original['id']) === runId &&
      String(original['run_number']) === runNumber &&
      original['path'] === '.github/workflows/release.yml' &&
      original['head_branch'] === 'main' &&
      object(original['repository'])['full_name'] === repository &&
      typeof head === 'string' &&
      revisionPattern.test(head) &&
      ((original['event'] === 'push' && head === revision) ||
        (original['event'] === 'workflow_dispatch' &&
          run(['rev-list', '--first-parent', head]).split('\n').includes(revision))),
    'Unexpected original main release run',
  );
  run(['merge-base', '--is-ancestor', head, trackingRef]);
  const result = object(await read(`${runId}/jobs?filter=all&per_page=100`));
  const jobs = result['jobs'];
  assert(
    Array.isArray(jobs) &&
      jobs.length === result['total_count'] &&
      jobs.map(object).some((job) => {
        const steps = job['steps'];
        return (
          job['name'] === 'docker' &&
          job['run_id'] === original['id'] &&
          job['head_sha'] === head &&
          Array.isArray(steps) &&
          steps
            .map(object)
            .some(
              (step) =>
                step['name'] === `Built main ${revision} at ${digest}` &&
                step['status'] === 'completed' &&
                step['conclusion'] === 'success',
            )
        );
      }),
    'Original release run does not confirm this revision and digest',
  );
  return { selected: { version: 'latest', revision, digest }, runId, runNumber };
}

async function verifyBuild(
  source: Source & GraphReader,
  build: Build,
  report: (line: string) => void,
) {
  const { selected, runNumber, runId } = build;
  assert.deepEqual(
    await source.mainIndex(selected.digest),
    { ...selected, runNumber, runId },
    'GHCR index does not identify this main commit and workflow run number and ID',
  );
  await reportGraph(source, selected, report);
  report(
    `Main commit ${selected.revision} built by [release run ${runNumber}](https://github.com/${repository}/actions/runs/${runId}) at ${selected.digest}.`,
  );
}

// This job holds the GHCR writer lock from the build through the public alias read-back.
export async function promoteMainLatest(
  env: NodeJS.ProcessEnv,
  deps: {
    git: Git;
    source: WriterSource & GraphReader;
    hub: GraphReader & Pick<PublicRegistry, 'latestDigest'>;
    promote: (digest: string) => void;
    report: (line: string) => void;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<Identity | null> {
  const build = selectMain(env, deps.git);
  const { selected, runNumber } = build;
  const { digest, revision } = selected;
  const isMainTip = () => {
    const remote = deps.git(['ls-remote', '--exit-code', 'origin', mainRef]);
    if (remote === `${revision}\t${mainRef}`) return true;
    deps.report(`Skipped GHCR latest for ${revision}: protected main has advanced.`);
    return false;
  };
  await verifyBuild(deps.source, build, deps.report);
  const previous = await deps.source.mainIndex('latest');
  if (previous?.digest !== digest) {
    assert.equal(
      (await deps.source.mainTag(revision)).index?.digest,
      digest,
      'GHCR SHA tag differs from selected digest',
    );
    if (!isMainTip()) return null;
  }
  if (previous?.revision === revision) {
    assert(previous.runNumber, 'Existing same-commit GHCR latest has no workflow run number');
    if (previous.runNumber === runNumber)
      assert.equal(previous.digest, digest, 'Conflicting digest for the same build run');
    if (BigInt(previous.runNumber) > BigInt(runNumber)) {
      deps.report(
        `Skipped GHCR latest for ${revision}: run ${previous.runNumber} already published it.`,
      );
      return null;
    }
  } else if (previous) {
    deps.git(['merge-base', '--is-ancestor', previous.revision, revision]);
  }
  if (previous?.digest !== digest) {
    if (!isMainTip()) return null;
    deps.promote(digest);
  }
  await confirmTag('GHCR latest', digest, previous?.digest ?? null, {
    read: () => deps.source.latestDigest(),
    wait: deps.wait,
  });
  deps.report(
    `Verified ${image}:latest at ${digest}, main commit ${revision}, release run number ${runNumber}.`,
  );
  // A full retry should not request another environment deployment for a complete mirror.
  if (previous?.digest === digest && (await deps.hub.latestDigest()) === digest) {
    try {
      await reportGraph(deps.hub, selected, deps.report);
      deps.report('Both registries already verified. No Docker Hub deployment required.');
      return null;
    } catch (error) {
      if (!(error instanceof MissingContent)) throw error;
    }
  }
  return selected;
}

class Superseded extends Error {}

// The mirror holds the same lock as GHCR publication. A partial read-back can be
// recovered as long as this digest still owns GHCR latest, even if main has advanced.
export async function mirrorMainLatest(
  env: NodeJS.ProcessEnv,
  deps: {
    git: Git;
    source: Source & GraphReader;
    hub: GraphReader & Pick<PublicRegistry, 'latestDigest'>;
    confirmPublic: () => Promise<void>;
    copy: (selected: Identity, beforeCopy: () => Promise<void>) => Promise<boolean>;
    report: (line: string) => void;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<Identity | null> {
  const build = selectMain(env, deps.git);
  const { selected, runNumber } = build;
  const { digest, revision } = selected;
  const requireCurrent = async () => {
    const current = await deps.source.latestDigest();
    assert(current, 'GHCR latest is missing');
    if (current !== digest) throw new Superseded(`GHCR latest now serves ${current}`);
  };
  const verifyDestination = async () => {
    await reportGraph(deps.hub, selected, deps.report);
    assert.equal(
      await deps.source.latestDigest(),
      digest,
      'GHCR latest changed during verification',
    );
    assert.equal(
      await deps.hub.latestDigest(),
      digest,
      'Docker Hub latest changed during verification',
    );
  };
  const reportVerified = (result: string) => {
    deps.report(
      `${result}. Both public latest tags resolve to ${digest}, main commit ${revision}, release run number ${runNumber}.`,
    );
    return selected;
  };
  try {
    await requireCurrent();
    await verifyBuild(deps.source, build, deps.report);
    await deps.confirmPublic();
    const previous = await deps.hub.latestDigest();
    if (previous === digest) {
      try {
        await verifyDestination();
        return reportVerified('Docker Hub already serves the complete index');
      } catch (error) {
        if (!(error instanceof MissingContent)) throw error;
      }
    }
    const acknowledged = await deps.copy(selected, async () => {
      assert.equal(
        await deps.hub.latestDigest(),
        previous,
        'Docker Hub latest changed before copy',
      );
      await requireCurrent();
    });
    await confirmTag('Docker Hub latest', digest, previous, {
      read: () => deps.hub.latestDigest(),
      verify: verifyDestination,
      wait: deps.wait,
    });
    return reportVerified(
      acknowledged ? 'Copied the complete index' : 'Verified an uncertain copy',
    );
  } catch (error) {
    if (!(error instanceof Superseded)) throw error;
    deps.report(
      `Skipped Docker Hub latest for main commit ${revision} at ${digest}: ${error.message}.`,
    );
    return null;
  }
}

async function main() {
  const mode = process.argv[2];
  const env = process.env;
  const output = env['GITHUB_OUTPUT'];
  assert(output, 'Missing main publication output file');
  const source = new PublicRegistry('ghcr.io');
  if (mode === 'policy') {
    appendFileSync(output, `revision=${mainRevision(env, git)}\n`);
    return;
  }
  if (mode === 'prepare') {
    const prior = await prepareMain(env, git, source, async (path) => {
      const response = await fetch(
        `https://api.github.com/repos/${repository}/actions/runs/${path}`,
        {
          headers: { Authorization: `Bearer ${env['GH_TOKEN']}` },
          signal: AbortSignal.timeout(30_000),
          redirect: 'error',
        },
      );
      assert(response.ok, `Cannot verify original release run (HTTP ${response.status})`);
      return response.json();
    });
    if ('buildTag' in prior) {
      appendFileSync(output, `build-tag=${prior.buildTag}\n`);
      summary(`Building ${prior.buildTag}.`);
    } else {
      summary(
        `Reusing ${prior.selected.revision} from run ${prior.runNumber} at ${prior.selected.digest}.`,
      );
      appendFileSync(
        output,
        `digest=${prior.selected.digest}\nbuild-id=${prior.runId}\nbuild-number=${prior.runNumber}\n`,
      );
    }
    return;
  }
  assert(mode === 'promote' || mode === 'mirror', 'Invalid main publication operation');
  const selected =
    mode === 'promote'
      ? await promoteMainLatest(env, {
          git,
          source,
          hub: new PublicRegistry('docker.io'),
          promote: (digest) => {
            execFileSync(
              'docker',
              ['buildx', 'imagetools', 'create', '--tag', `${image}:latest`, `${image}@${digest}`],
              { stdio: 'inherit', timeout: 120_000 },
            );
          },
          report: summary,
        })
      : await mirrorMainLatest(env, {
          git,
          source,
          hub: new PublicRegistry('docker.io'),
          confirmPublic: requirePublicHub,
          copy: (selected, beforeCopy) => copyImage(selected, 'latest', env, undefined, beforeCopy),
          report: summary,
        });
  if (selected) {
    appendFileSync(output, `digest=${selected.digest}\nrevision=${selected.revision}\n`);
    if (mode === 'promote')
      appendFileSync(output, `build-id=${env['BUILD_ID']}\nbuild-number=${env['BUILD_NUMBER']}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    summary(
      `Main image publication failed. ${error instanceof Error ? error.message : 'Unknown error'}.`,
    );
    process.exitCode = 1;
  });
}
