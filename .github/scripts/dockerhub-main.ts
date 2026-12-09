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
import { digestPattern, repository, revisionPattern } from './mcp-registry.ts';

const mainRef = 'refs/heads/main';
const trackingRef = 'refs/remotes/origin/main';
const image = `ghcr.io/${repository}`;
type Git = typeof git;

function selectMain(env: NodeJS.ProcessEnv, run: Git) {
  const revision = env['RELEASE_COMMIT'] ?? '';
  const digest = env['RELEASE_IMAGE_DIGEST'] ?? '';
  const runNumber = env['GITHUB_RUN_NUMBER'] ?? '';
  assert(
    revisionPattern.test(revision) &&
      digestPattern.test(digest) &&
      runNumberPattern.test(runNumber),
    'Invalid main build revision, digest or run number',
  );
  assert(
    env['GITHUB_ACTIONS'] === 'true' &&
      env['GITHUB_REPOSITORY'] === repository &&
      env['GITHUB_EVENT_NAME'] === 'push' &&
      env['GITHUB_REF'] === mainRef &&
      env['GITHUB_REF_PROTECTED'] === 'true' &&
      env['GITHUB_WORKFLOW_REF'] === `${repository}/.github/workflows/release.yml@${mainRef}` &&
      env['GITHUB_SHA'] === revision &&
      run(['rev-parse', 'HEAD']) === revision,
    'Expected the upstream release workflow on the checked-out protected main commit',
  );
  return { selected: { version: 'latest', revision, digest }, runNumber };
}

type Source = Pick<PublicRegistry, 'mainIndex' | 'latestDigest'>;

async function verifyBuild(source: Source, selected: Identity, runNumber: string) {
  assert.deepEqual(
    await source.mainIndex(selected.digest),
    { ...selected, runNumber },
    'GHCR index does not identify this main commit and workflow run number',
  );
}

// This job holds the GHCR writer lock from the build through the public alias read-back.
export async function promoteMainLatest(
  env: NodeJS.ProcessEnv,
  deps: {
    git: Git;
    source: Source;
    promote: (digest: string) => void;
    report: (line: string) => void;
    wait?: (ms: number) => Promise<void>;
  },
): Promise<Identity | null> {
  const { selected, runNumber } = selectMain(env, deps.git);
  const { digest, revision } = selected;
  const isMainTip = () => {
    const remote = deps.git(['ls-remote', '--exit-code', 'origin', mainRef]);
    if (remote === `${revision}\t${mainRef}`) return true;
    deps.report(`Skipped GHCR latest for ${revision}: protected main has advanced.`);
    return false;
  };
  if (!isMainTip()) return null;
  await verifyBuild(deps.source, selected, runNumber);
  const previous = await deps.source.mainIndex('latest');
  if (previous?.revision === revision) {
    assert(previous.runNumber, 'Existing same-commit GHCR latest has no workflow run number');
    if (BigInt(previous.runNumber) > BigInt(runNumber)) {
      deps.report(
        `Skipped GHCR latest for ${revision}: run ${previous.runNumber} already published it.`,
      );
      return null;
    }
  } else if (previous) {
    deps.git(['merge-base', '--is-ancestor', previous.revision, revision]);
  }
  if (!isMainTip()) return null;
  if (previous?.digest !== digest) deps.promote(digest);
  await confirmTag('GHCR latest', digest, previous?.digest ?? null, {
    read: () => deps.source.latestDigest(),
    wait: deps.wait,
  });
  deps.report(
    `Verified ${image}:latest at ${digest}, main commit ${revision}, release run number ${runNumber}.`,
  );
  return selected;
}

class Superseded extends Error {}
type GraphReader = Pick<PublicRegistry, 'host' | 'verify'>;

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
  const { selected, runNumber } = selectMain(env, deps.git);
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
    deps.git(['fetch', '--no-tags', 'origin', `+${mainRef}:${trackingRef}`]);
    deps.git(['merge-base', '--is-ancestor', revision, trackingRef]);
    await verifyBuild(deps.source, selected, runNumber);
    await reportGraph(deps.source, selected, deps.report);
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
  assert(mode === 'promote' || mode === 'mirror', 'Invalid main publication operation');
  const selected =
    mode === 'promote'
      ? await promoteMainLatest(env, {
          git,
          source,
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
  if (selected)
    appendFileSync(output, `digest=${selected.digest}\nrevision=${selected.revision}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    summary(
      `Main image publication failed. ${error instanceof Error ? error.message : 'Unknown error'}.`,
    );
    process.exitCode = 1;
  });
}
