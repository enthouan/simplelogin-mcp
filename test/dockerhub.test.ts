import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import {
  checkHistoryDispatch,
  checkHistoryTags,
  historicalImages,
} from '../.github/scripts/dockerhub-history.js';
import { mirrorMainLatest } from '../.github/scripts/dockerhub-main.js';
import {
  copyImage,
  planTag,
  publishTag,
  selectedRelease,
  verifiedPreviewTagObject,
  verifyRemoteRelease,
} from '../.github/scripts/dockerhub.js';
import { type Identity, MissingContent } from '../.github/scripts/dockerhub-registry.js';
import {
  originalToolNames,
  releaseExpectations,
  smokeArguments,
  verifyDiscovery,
  withAnonymousDocker,
} from '../.github/scripts/smoke-release-image.js';

const version = '1.9.9';
const revision = 'a'.repeat(40);
const selected = { version, revision, digest: 'sha256:' + '1'.repeat(64) };
const other = { version: '1.8.0', revision: 'b'.repeat(40), digest: 'sha256:' + '2'.repeat(64) };
const repo = 'enthouan/simplelogin-mcp';
const manifest = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8')) as {
  version: string;
  packages: [{ identifier: string }];
};
const tagMetadata = {
  ...manifest,
  version,
  packages: [{ ...manifest.packages[0], identifier: `ghcr.io/${repo}:${version}` }],
};

const env = {
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: repo,
  GITHUB_EVENT_NAME: 'push',
  GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/release.yml@refs/tags/v${version}`,
  GITHUB_REF: 'refs/tags/v' + version,
  GITHUB_SHA: revision,
  RELEASE_TAG: 'v' + version,
  RELEASE_COMMIT: revision,
  RELEASE_IMAGE_DIGEST: selected.digest,
};
function releaseGit(args: string[]) {
  if (args[0] === 'rev-parse') return revision;
  if (args[0] === 'cat-file') return 'tag';
  if (args[0] === 'merge-base') return '';
  if (args[1] === revision + ':server.json') return JSON.stringify(tagMetadata);
  if (args[1] === revision + ':package.json') return JSON.stringify({ version });
  throw new Error('Unexpected Git command: ' + args.join(' '));
}

describe('Docker Hub release identity', () => {
  it('binds the Docker outputs to a canonical annotated upstream push and validated release metadata', () => {
    expect(selectedRelease(env, releaseGit)).toEqual(selected);
    for (const overrides of [
      { GITHUB_ACTIONS: '' },
      { GITHUB_REPOSITORY: 'fork/simplelogin-mcp' },
      { GITHUB_EVENT_NAME: 'pull_request' },
      { GITHUB_EVENT_NAME: 'workflow_run' },
      { GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/ci.yml@refs/tags/v${version}` },
      { GITHUB_REF: 'refs/heads/main' },
      { RELEASE_TAG: 'v1.09.9' },
      { RELEASE_TAG: 'v1.9.9-rc.1' },
      { RELEASE_TAG: 'v1.9.9+meta' },
      { RELEASE_TAG: 'latest' },
      { RELEASE_IMAGE_DIGEST: 'sha256:invalid' },
      { RELEASE_COMMIT: 'main' },
      { RELEASE_COMMIT: other.revision },
      { GITHUB_REF: 'refs/tags/v1.2.3' },
    ])
      expect(() => selectedRelease({ ...env, ...overrides }, releaseGit)).toThrow();
  });

  it('permits trusted-main recovery, checks checkout/ancestry, and reads only tagged data', () => {
    const dispatch = {
      ...env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/dockerhub.yml@refs/heads/main`,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: other.revision,
    };
    const run = vi.fn((args: string[]) => (args[1] === 'HEAD' ? other.revision : releaseGit(args)));
    expect(selectedRelease(dispatch, run)).toEqual(selected);
    expect(run).toHaveBeenCalledWith([
      'merge-base',
      '--is-ancestor',
      'HEAD',
      'refs/remotes/origin/main',
    ]);
    expect(run).toHaveBeenCalledWith([
      'merge-base',
      '--is-ancestor',
      revision,
      'refs/remotes/origin/main',
    ]);
    expect(() => selectedRelease({ ...dispatch, GITHUB_REF: 'refs/heads/topic' }, run)).toThrow();
    const releaseWorkflowOnMain = `${repo}/.github/workflows/release.yml@refs/heads/main`;
    expect(() =>
      selectedRelease({ ...dispatch, GITHUB_WORKFLOW_REF: releaseWorkflowOnMain }, run),
    ).toThrow('Unexpected recovery workflow');
    expect(() => selectedRelease(dispatch, releaseGit)).toThrow('implementation');
    for (const [command, value] of [
      ['cat-file', 'commit'],
      ['show', '{}'],
    ]) {
      expect(() =>
        selectedRelease(dispatch, (args) => (args[0] === command ? value! : run(args))),
      ).toThrow();
    }
  });

  it('rechecks the previewed remote tag object, commit and ancestry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dockerhub-tag-test-'));
    const git = (args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Docker Hub test',
          '-c',
          'user.email=test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'tag.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      ).trimEnd();
    try {
      git(['init', '-b', 'main']);
      git(['remote', 'add', 'origin', dir]);
      git(['commit', '--allow-empty', '-m', 'selected']);
      const sha = git(['rev-parse', 'HEAD']);
      git(['tag', '-a', 'v' + version, '-m', 'selected']);
      const ref = `refs/tags/v${version}`;
      const tagObject = git(['rev-parse', ref]);
      const preview = { PREVIEW_TAG_OBJECT: tagObject };
      const check = () => verifyRemoteRelease({ ...selected, revision: sha }, tagObject, git);
      git(['commit', '--allow-empty', '-m', 'newer']);
      git(['switch', '-c', 'unmerged']);
      git(['commit', '--allow-empty', '-m', 'unmerged']);
      git(['tag', '-a', 'v2.0.0', '-m', 'other branch']);
      expect(check).not.toThrow();
      expect(verifiedPreviewTagObject(version, preview, git)).toBe(tagObject);
      const unmerged = { ...selected, version: '2.0.0', revision: git(['rev-parse', 'HEAD']) };
      expect(() =>
        verifyRemoteRelease(unmerged, git(['rev-parse', 'refs/tags/v2.0.0']), git),
      ).toThrow('merge-base');
      git(['tag', '-f', '-a', 'v' + version, sha, '-m', 'replacement annotation']);
      expect(git(['rev-parse', `${ref}^{commit}`])).toBe(sha);
      expect(git(['rev-parse', ref])).not.toBe(tagObject);
      expect(() => verifiedPreviewTagObject(version, preview, git)).toThrow('differs from preview');
      expect(check).toThrow('Selected annotated tag object changed');
      git(['tag', '-d', 'v' + version]);
      expect(check).toThrow("couldn't find remote ref");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.each([undefined, '', 'refs/tags/v1.9.9'])(
    'requires a full preview tag object for publishing (%s)',
    (pin) => {
      const run = vi.fn();
      expect(() => verifiedPreviewTagObject(version, { PREVIEW_TAG_OBJECT: pin }, run)).toThrow(
        'Missing or invalid previewed tag object',
      );
      expect(run).not.toHaveBeenCalled();
    },
  );
});

function state(initial: Record<string, Identity> = {}) {
  const tags = new Map(Object.entries(initial));
  const checkSource = vi.fn<() => void>();
  const tag = vi.fn((name: string) => Promise.resolve(tags.get(name) ?? null));
  const verify = vi.fn<() => Promise<Record<string, string>>>().mockResolvedValue({});
  const copy = vi.fn((name: string) => {
    tags.set(name, selected);
    return true;
  });
  const report = vi.fn<(line: string) => void>();
  const wait = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
  const deps = { checkSource, tag, verify };
  const publish = (name: string) => publishTag(name, selected, deps, copy, report, wait);
  return { tags, deps, copy, publish, report, wait };
}

describe('pinned historical originals', () => {
  it('restricts the batch to the thirteen original exact releases through 1.0.2', () => {
    expect(historicalImages.map((image) => image.version)).toEqual([
      '0.1.0',
      '0.2.0',
      '0.3.0',
      '0.4.0',
      '0.5.0',
      '0.6.0',
      '0.7.0',
      '0.8.0',
      '0.8.1',
      '0.9.0',
      '1.0.0',
      '1.0.1',
      '1.0.2',
    ]);
    expect(new Set(historicalImages.map((image) => image.digest)).size).toBe(13);
    expect(
      historicalImages
        .filter((image) => image.sourceTag.startsWith('v'))
        .map((image) => image.version),
    ).toEqual(['0.1.0', '0.2.0']);
  });

  it('requires the approved anchor on protected main, using the normal recovery identity checks', () => {
    const anchor = {
      ...env,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/dockerhub.yml@refs/heads/main`,
      RELEASE_TAG: 'v1.0.5',
      PREVIEW_TAG_OBJECT: 'c'.repeat(40),
      RELEASE_COMMIT: '810cdbaf161c085cfc7d5377d880cdd9ec92e848',
      RELEASE_IMAGE_DIGEST:
        'sha256:282b6580824c44dc1f229a9d16e7acf53201af4740ae8ca4ad7c82da4dde1a03',
    };
    const run = (args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === 'refs/tags/v1.0.5')
        return anchor.PREVIEW_TAG_OBJECT;
      if (args[0] === 'rev-parse')
        return args[1] === 'HEAD' ? env.GITHUB_SHA : anchor.RELEASE_COMMIT;
      if (args[1] === anchor.RELEASE_COMMIT + ':server.json')
        return JSON.stringify({
          ...manifest,
          version: '1.0.5',
          packages: [{ ...manifest.packages[0], identifier: `ghcr.io/${repo}:1.0.5` }],
        });
      if (args[1] === anchor.RELEASE_COMMIT + ':package.json') return '{"version":"1.0.5"}';
      return releaseGit(args);
    };
    expect(checkHistoryDispatch(anchor, run).tagObject).toBe(anchor.PREVIEW_TAG_OBJECT);
    for (const overrides of [
      { GITHUB_EVENT_NAME: 'push' },
      { GITHUB_REF: 'refs/heads/feature' },
      { RELEASE_TAG: 'v1.0.6' },
      { RELEASE_COMMIT: other.revision },
      { RELEASE_IMAGE_DIGEST: other.digest },
      { PREVIEW_TAG_OBJECT: other.revision },
    ])
      expect(() => checkHistoryDispatch({ ...anchor, ...overrides }, run)).toThrow();
  });

  it('rejects missing tags, changed annotated tag objects and changed peeled targets', () => {
    const [early, annotated] = [historicalImages[0]!, historicalImages[2]!];
    const refs = [
      `${early.revision}\trefs/tags/v${early.version}`,
      `${annotated.tagObject}\trefs/tags/v${annotated.version}`,
      `${annotated.revision}\trefs/tags/v${annotated.version}^{}`,
    ];
    const tags = (refs: string[]) => checkHistoryTags([early, annotated], () => refs.join('\n'));
    expect(tags(refs)).toEqual(
      new Map([
        [early.version, early.revision],
        [annotated.version, annotated.revision],
      ]),
    );
    for (let i = 0; i < refs.length; i++) {
      expect(() => tags(refs.filter((_, n) => i !== n))).toThrow();
      expect(() =>
        tags(refs.map((ref, n) => (n === i ? ref.replace(/^[a-f0-9]+/, revision) : ref))),
      ).toThrow();
    }
  });

  it('requires distinct literal tool names in releases that predate the generated catalog', () => {
    const source = "server.registerTool(\n  'lookup', description, {});";
    expect(originalToolNames([source, "server.registerTool('list', config);"])).toEqual([
      'lookup',
      'list',
    ]);
    for (const files of [[], [source, source], [source, 'server.registerTool(computed, config);']])
      expect(() => originalToolNames(files)).toThrow();
  });
});

describe('immutable exact tags', () => {
  it('copies an absent exact tag and verifies a matching retry without touching latest', async () => {
    const s = state({ latest: other });
    await s.publish(version);
    await s.publish(version);
    expect(s.copy).toHaveBeenCalledExactlyOnceWith(version);
    expect(s.deps.verify).toHaveBeenCalledTimes(2);
    expect(s.deps.tag.mock.calls.every(([tag]) => tag === version)).toBe(true);
    expect(s.tags.get('latest')).toEqual(other);
  });

  it('rejects latest directly, before reading the source or destination', async () => {
    const s = state();
    await expect(s.publish('latest')).rejects.toThrow('selected exact');
    expect(s.deps.checkSource).not.toHaveBeenCalled();
    expect(s.deps.tag).not.toHaveBeenCalled();
    expect(s.copy).not.toHaveBeenCalled();
  });

  it('rejects an exact-tag conflict and unreadable registry responses before any write', async () => {
    const s = state({ [version]: { ...selected, digest: other.digest } });
    await expect(s.publish(version)).rejects.toThrow('Immutable conflict');
    s.deps.tag.mockRejectedValue(new Error('HTTP 403'));
    await expect(s.publish(version)).rejects.toThrow('403');
    expect(s.copy).not.toHaveBeenCalled();
  });

  it('repairs confirmed missing content behind the exact index and fails on corrupt or unreadable content', async () => {
    for (const error of [
      new MissingContent('missing blob'),
      new Error('digest mismatch'),
      new Error('HTTP 429'),
    ]) {
      const s = state({ [version]: selected });
      s.deps.verify.mockRejectedValueOnce(error);
      if (error instanceof MissingContent) {
        await s.publish(version);
        expect(s.copy).toHaveBeenCalledExactlyOnceWith(version);
        expect(s.deps.verify).toHaveBeenCalledTimes(2);
      } else {
        await expect(s.publish(version)).rejects.toThrow(error.message);
        expect(s.copy).not.toHaveBeenCalled();
      }
    }
  });

  it('rechecks the selected remote release and destination before a copy', async () => {
    const s = state();
    s.deps.checkSource
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => {
        throw new Error('Selected remote tag moved');
      });
    await expect(s.publish(version)).rejects.toThrow('moved');
    expect(s.copy).not.toHaveBeenCalled();
    const changed = state();
    changed.deps.tag.mockResolvedValueOnce(null).mockResolvedValueOnce(other);
    await expect(changed.publish(version)).rejects.toThrow('changed before write');
    expect(changed.copy).not.toHaveBeenCalled();
  });

  it('confirms lost responses from public state and bounds delayed/missing read-back without repeating writes', async () => {
    const s = state();
    s.copy.mockImplementation((name) => {
      s.tags.set(name, selected);
      return false;
    });
    s.deps.verify.mockRejectedValueOnce(new MissingContent('blob propagation'));
    await s.publish(version);
    expect(s.copy).toHaveBeenCalledTimes(1);
    expect(s.report.mock.calls.flat().join(' ')).toContain('uncertain');
    const incomplete = state();
    incomplete.copy.mockReturnValue(false);
    await expect(incomplete.publish(version)).rejects.toThrow('unconfirmed');
    expect(incomplete.copy).toHaveBeenCalledTimes(1);
    expect(incomplete.wait).toHaveBeenCalledTimes(2);
  });

  it('stops on conflicting read-back, graph verification failure, or failed release lookup', async () => {
    const s = state();
    s.copy.mockImplementation((name) => {
      s.tags.set(name, other);
      return true;
    });
    await expect(s.publish(version)).rejects.toThrow('Conflicting read-back');
    expect(s.wait).not.toHaveBeenCalled();
    const invalid = state();
    invalid.deps.verify.mockRejectedValue(new Error('bad SBOM subject'));
    await expect(invalid.publish(version)).rejects.toThrow('bad SBOM');
    expect(invalid.copy).toHaveBeenCalledTimes(1);
    const missing = state();
    missing.deps.checkSource.mockImplementation(() => {
      throw new Error('Selected remote tag missing');
    });
    await expect(planTag(version, selected, missing.deps)).rejects.toThrow('missing');
    expect(missing.deps.tag).not.toHaveBeenCalled();
  });
});

describe('Docker Hub main mirror', () => {
  const main = { ...selected, version: 'latest' };
  const mainEnv = {
    ...env,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_PROTECTED: 'true',
    GITHUB_RUN_NUMBER: '104',
    BUILD_ID: '1234',
    BUILD_NUMBER: '104',
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/release.yml@refs/heads/main`,
  };
  function mirror(previous: string | null = other.digest) {
    let hubDigest = previous;
    const platforms = { amd64: selected.digest, arm64: other.digest };
    const source = {
      host: 'ghcr.io' as const,
      mainIndex: vi
        .fn()
        .mockResolvedValue({ ...main, runNumber: mainEnv.BUILD_NUMBER, runId: mainEnv.BUILD_ID }),
      latestDigest: vi.fn().mockResolvedValue(main.digest),
      verify: vi.fn().mockResolvedValue(platforms),
    };
    const hub = {
      host: 'docker.io' as const,
      latestDigest: vi.fn(() => Promise.resolve(hubDigest)),
      verify: vi.fn().mockResolvedValue(platforms),
    };
    const write = vi.fn((image: Identity) => {
      hubDigest = image.digest;
      return true;
    });
    const deps = {
      git: vi.fn((args: string[]) =>
        ['rev-parse', 'rev-list'].includes(args[0]!) ? revision : '',
      ),
      source,
      hub,
      confirmPublic: vi.fn().mockResolvedValue(undefined),
      copy: async (image: Identity, beforeCopy: () => Promise<void>) => {
        await beforeCopy();
        return write(image);
      },
      report: vi.fn(),
      wait: vi.fn().mockResolvedValue(undefined),
    };
    return { deps, write, platforms, run: () => mirrorMainLatest(mainEnv, deps) };
  }

  it('catches up from the still-published digest after main advances and verifies a matching retry', async () => {
    const { deps, run, write } = mirror();
    await expect(run()).resolves.toEqual(main);
    await expect(run()).resolves.toEqual(main);
    expect(deps.git).toHaveBeenCalledWith([
      'merge-base',
      '--is-ancestor',
      revision,
      'refs/remotes/origin/main',
    ]);
    expect(deps.git.mock.calls.every(([args]) => args[0] !== 'ls-remote')).toBe(true);
    expect(write).toHaveBeenCalledExactlyOnceWith(main);
    expect(deps.source.verify).toHaveBeenCalledWith(main);
    expect(deps.hub.verify).toHaveBeenCalledTimes(2);
    expect(deps.report.mock.calls.flat().join(' ')).toContain(main.digest);
    expect(deps.report.mock.calls.flat().join(' ')).toContain(revision);
  });

  it('skips superseded retries before any verification or write', async () => {
    const { deps, run, write } = mirror();
    deps.source.latestDigest.mockResolvedValue(other.digest);
    await expect(run()).resolves.toBeNull();
    expect(deps.confirmPublic).not.toHaveBeenCalled();
    expect(deps.source.verify).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(deps.report.mock.calls.flat().join(' ')).toContain('Skipped');
  });

  it('rechecks GHCR latest immediately before the copy', async () => {
    const { deps, run, write } = mirror();
    deps.source.latestDigest.mockResolvedValueOnce(main.digest).mockResolvedValue(other.digest);
    await expect(run()).resolves.toBeNull();
    expect(deps.source.verify).toHaveBeenCalledWith(main);
    expect(write).not.toHaveBeenCalled();
  });

  it('fails a read-back if either public alias changed during verification', async () => {
    for (const registry of ['source', 'hub'] as const) {
      const { deps, run, write, platforms } = mirror();
      deps.hub.verify.mockImplementationOnce(() => {
        deps[registry].latestDigest.mockResolvedValue(other.digest);
        return Promise.resolve(platforms);
      });
      await expect(run()).rejects.toThrow('latest changed during verification');
      expect(write).toHaveBeenCalledTimes(1);
    }
  });

  it('repairs a partially copied matching index and confirms an uncertain write', async () => {
    const { deps, run, write } = mirror(main.digest);
    deps.hub.verify.mockRejectedValueOnce(new MissingContent('missing platform'));
    write.mockReturnValue(false);
    await expect(run()).resolves.toEqual(main);
    expect(write).toHaveBeenCalledExactlyOnceWith(main);
    expect(deps.report.mock.calls.flat().join(' ')).toContain('Verified an uncertain copy');
  });

  it('repairs only the original digest on dispatch after a failed copy and skips a late superseded approval', async () => {
    const { deps, write } = mirror();
    const dispatched = {
      ...mainEnv,
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_SHA: other.revision,
      DISPATCH_REVISION: revision,
      GITHUB_RUN_NUMBER: '200',
      GITHUB_RUN_ID: '5678',
    };
    deps.git.mockImplementation((args) =>
      args[0] === 'rev-parse'
        ? other.revision
        : args[0] === 'rev-list'
          ? other.revision + '\n' + revision
          : '',
    );
    const run = () => mirrorMainLatest(dispatched, deps);
    write.mockReturnValueOnce(false);
    await expect(run()).rejects.toThrow('unconfirmed');
    await expect(mirrorMainLatest({ ...dispatched, BUILD_ID: '5678' }, deps)).rejects.toThrow(
      'does not identify',
    );
    await expect(run()).resolves.toEqual(main);
    deps.source.latestDigest.mockResolvedValue(other.digest);
    await expect(run()).resolves.toBeNull();
    expect(write.mock.calls).toEqual([[main], [main]]);
  });

  it('cannot use a manual recovery run or a release digest as a main publisher', async () => {
    const { deps, run, write } = mirror();
    await expect(
      mirrorMainLatest({ ...mainEnv, GITHUB_EVENT_NAME: 'workflow_dispatch' }, deps),
    ).rejects.toThrow('protected main');
    deps.source.mainIndex.mockResolvedValue({ ...selected, runNumber: mainEnv.GITHUB_RUN_NUMBER });
    await expect(run()).rejects.toThrow('does not identify this main commit');
    expect(write).not.toHaveBeenCalled();
  });
});

describe('publisher and anonymous smoke isolation', () => {
  const publisher = {
    DOCKERHUB_CONFIRMED_REPOSITORY: 'docker.io/' + repo,
    DOCKERHUB_USERNAME: 'test-publisher',
    DOCKERHUB_TOKEN: 'synthetic-token',
    DOCKER_CONFIG: '/unrelated',
    PATH: process.env['PATH'],
  };
  it.each(['success', 'login failure', 'copy failure'])(
    'isolates stdin credentials and removes only its private directory on %s',
    async (outcome) => {
      let dir = '';
      const run = vi.fn((args: string[], env: NodeJS.ProcessEnv, input?: string) => {
        dir = env['HOME']!;
        expect(env).toEqual({
          HOME: dir,
          DOCKER_CONFIG: dir,
          REGCTL_CONFIG: join(dir, 'regctl.json'),
          PATH: publisher.PATH,
        });
        expect(existsSync(dir)).toBe(true);
        expect(args.join(' ')).not.toContain('synthetic-token');
        if (args[1] === 'login') {
          expect(input).toBe('synthetic-token');
          return outcome !== 'login failure';
        }
        expect(input).toBeUndefined();
        return args[1] !== 'copy' || outcome !== 'copy failure';
      });
      if (outcome === 'login failure')
        await expect(copyImage(selected, version, publisher, run)).rejects.toThrow('login failed');
      else
        await expect(copyImage(selected, version, publisher, run)).resolves.toBe(
          outcome === 'success',
        );
      expect(existsSync(dir)).toBe(false);
      expect(run.mock.calls[0]?.[0]).toEqual([
        'config',
        'set',
        '--docker-cred=false',
        '--docker-cert=false',
      ]);
      if (outcome !== 'login failure')
        expect(run.mock.calls.at(-1)?.[0]).toEqual([
          'image',
          'copy',
          '--force-recursive',
          `ghcr.io/${repo}@${selected.digest}`,
          `docker.io/${repo}:${version}`,
        ]);
    },
  );
  it.each(['', 'docker.io/enthouan/another-repo'])(
    'reports the required destination before invoking regctl when confirmation is %j',
    async (confirmation) => {
      const run = vi.fn();
      const env = { ...publisher, DOCKERHUB_CONFIRMED_REPOSITORY: confirmation };
      await expect(copyImage(selected, version, env, run)).rejects.toThrow(
        `DOCKERHUB_CONFIRMED_REPOSITORY=docker.io/${repo}`,
      );
      expect(run).not.toHaveBeenCalled();
    },
  );
  it('fails before login when publisher credentials are missing', async () => {
    for (const key of ['DOCKERHUB_TOKEN', 'DOCKERHUB_USERNAME']) {
      const run = vi.fn();
      await expect(copyImage(selected, version, { ...publisher, [key]: '' }, run)).rejects.toThrow(
        'Provision DOCKERHUB_USERNAME and DOCKERHUB_TOKEN in the dockerhub environment',
      );
      expect(run).not.toHaveBeenCalled();
    }
  });
  it('checks main alias ownership after login and before regctl copies the recursive index', async () => {
    const run = vi.fn<(args: string[]) => boolean>(() => true);
    await expect(copyImage(selected, 'latest', publisher, run)).rejects.toThrow(
      'Invalid copy reference',
    );
    const main = { ...selected, version: 'latest' };
    const beforeCopy = vi.fn(() => {
      expect(run).toHaveBeenCalledTimes(2);
      return Promise.resolve();
    });
    await expect(copyImage(main, 'latest', publisher, run, beforeCopy)).resolves.toBe(true);
    expect(beforeCopy).toHaveBeenCalledOnce();
    expect(run.mock.lastCall?.[0]).toEqual([
      'image',
      'copy',
      '--force-recursive',
      `ghcr.io/${repo}@${selected.digest}`,
      `docker.io/${repo}:latest`,
    ]);
  });
  it('uses an independent helper-free Docker config for public pulls and cleans it on failure', async () => {
    let path = '';
    await expect(
      withAnonymousDocker((config) => {
        path = config;
        expect(JSON.parse(readFileSync(join(config, 'config.json'), 'utf8'))).toEqual({
          auths: { 'unused.invalid': {} },
        });
        return Promise.reject(new Error('pull failed'));
      }),
    ).rejects.toThrow('pull failed');
    expect(existsSync(path)).toBe(false);
  });
  it('accepts only the two intended digests and the local smoke image', () => {
    for (const host of ['docker.io', 'ghcr.io'])
      expect(smokeArguments(`${host}/${repo}@${selected.digest}`, 'check')).toContain(
        '--pull=never',
      );
    for (const image of [
      `docker.io/${repo}:latest`,
      `docker.io/${repo}@sha256:a`,
      `docker.io/other/repo@${selected.digest}`,
      `example.org/${repo}@${selected.digest}`,
      `docker.io/${repo}:1.9.9@${selected.digest}`,
    ])
      expect(() => smokeArguments(image, 'check')).toThrow();
  });
  it('uses the selected release version and generated catalog; rejects missing, extra, duplicate and malformed rows', () => {
    const read = (ref: string) =>
      ref === revision + ':package.json'
        ? '{"version":"0.8.0"}'
        : ref === revision + ':TOOL_CATALOG.md'
          ? '| Tool | Category |\n| --- | --- |\n| `historical_tool` | account |'
          : '';
    const expected = releaseExpectations(revision, read);
    expect(expected).toEqual({ version: '0.8.0', names: ['historical_tool'] });
    const info = { name: 'simplelogin-mcp', version: expected.version };
    verifyDiscovery(info, ['historical_tool'], expected.version, expected.names);
    for (const names of [[], ['extra'], ['historical_tool', 'historical_tool']])
      expect(() => verifyDiscovery(info, names, expected.version, expected.names)).toThrow();
    for (const row of ['| broken |', '| `historical_tool` |'])
      expect(() =>
        releaseExpectations(revision, (ref) => read(ref) + (ref.endsWith('.md') ? '\n' + row : '')),
      ).toThrow();
  });
});

interface Step {
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
}
interface Job {
  needs?: string;
  if?: string;
  uses?: string;
  permissions?: Record<string, string>;
  environment?: string;
  concurrency?: { group: string };
  secrets?: Record<string, string>;
  with?: Record<string, string>;
  steps?: Step[];
  outputs?: Record<string, string>;
  env?: Record<string, string>;
}
function workflow(name: string) {
  return parse(
    readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8'),
  ) as {
    name: string;
    on: Record<
      string,
      {
        inputs?: Record<string, { default?: boolean }>;
        secrets?: Record<string, { required: boolean }>;
      }
    >;
    jobs: Record<string, Job>;
    permissions: Record<string, string>;
    concurrency?: unknown;
  };
}
describe('Docker Hub workflow wiring', () => {
  const release = workflow('release');
  const dockerhub = workflow('dockerhub');
  const preview = dockerhub.jobs['preview']!;
  const writer = dockerhub.jobs['publish']!;
  const mirror = dockerhub.jobs['latest']!;
  const caller = release.jobs['dockerhub']!;
  it('passes the named secrets to the dockerhub workflow and environment', () => {
    expect(dockerhub.name).toBe('dockerhub');
    expect(release.jobs).not.toHaveProperty('docker-hub');
    expect(writer.environment).toBe('dockerhub');
    expect(mirror.environment).toBe('dockerhub');
    expect(dockerhub.on['workflow_call']?.secrets).toEqual({
      DOCKERHUB_USERNAME: { required: true },
      DOCKERHUB_TOKEN: { required: true },
    });
    expect(caller.secrets).toEqual({
      DOCKERHUB_USERNAME: '${{ secrets.DOCKERHUB_USERNAME }}',
      DOCKERHUB_TOKEN: '${{ secrets.DOCKERHUB_TOKEN }}',
    });
  });
  it('passes the verified preview tag object to every writer and the historical preview', () => {
    const stepOutput = '${{ steps.preview.outputs.tag-object }}';
    expect(preview.steps?.find((step) => step.id === 'preview')?.run).toBe(
      'node .github/scripts/dockerhub.ts preview',
    );
    expect(preview.outputs?.['tag-object']).toBe(stepOutput);
    expect(
      preview.steps?.find((step) => step.run?.includes('dockerhub-history.ts preview'))?.env?.[
        'PREVIEW_TAG_OBJECT'
      ],
    ).toBe(stepOutput);
    expect(writer.env?.['PREVIEW_TAG_OBJECT']).toBe('${{ needs.preview.outputs.tag-object }}');
  });
  it('fans out from verified GHCR without granting publishing permissions to the secondary workflow', () => {
    expect(dockerhub.name).toBe('dockerhub');
    expect(caller.uses).toBe('./.github/workflows/dockerhub.yml');
    expect(caller.needs).toBe('docker');
    expect(release.jobs['registry']?.needs).toBe('docker');
    expect(caller.if).toContain("needs.docker.outputs.main-digest != ''");
    expect(caller.if).toContain("needs.docker.outputs.main-revision != ''");
    expect(caller.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(caller.with).toEqual({
      'main-latest': "${{ github.ref == 'refs/heads/main' }}",
      'build-id': '${{ needs.docker.outputs.build-id }}',
      'build-number': '${{ needs.docker.outputs.build-number }}',
      tag: '${{ github.ref_name }}',
      revision: '${{ needs.docker.outputs.main-revision || needs.docker.outputs.revision }}',
      digest: '${{ needs.docker.outputs.main-digest || needs.docker.outputs.digest }}',
    });
    expect(caller.permissions).toEqual({ contents: 'read' });
    expect(dockerhub.permissions).toEqual({ contents: 'read' });
    expect(JSON.stringify([caller, dockerhub])).not.toMatch(
      /continue-on-error|secrets: inherit|id-token|packages: write/,
    );
  });
  it('routes retries and backfills through a single writer with a distinct lock from GHCR', () => {
    expect(Object.keys(dockerhub.on).sort()).toEqual(['workflow_call', 'workflow_dispatch']);
    expect(dockerhub.on['workflow_dispatch']?.inputs?.['publish']?.default).toBe(false);
    expect(preview.if).toContain("github.repository == 'enthouan/simplelogin-mcp'");
    expect(preview.if).toContain("github.ref == 'refs/heads/main'");
    expect(writer.needs).toBe('preview');
    expect(writer.if).toBe("github.event_name == 'push' || inputs.publish");
    expect(release.concurrency).toBeUndefined();
    expect(dockerhub.concurrency).toBeUndefined();
    expect(writer.concurrency).toEqual({
      group: 'dockerhub-publish-${{ github.repository }}',
      'cancel-in-progress': false,
      queue: 'max',
    });
    expect(writer.concurrency?.group).not.toBe(release.jobs['docker']?.concurrency?.group);
    expect(JSON.stringify(dockerhub)).not.toMatch(
      /build-push-action|mcp-publisher|mcp-registry\.ts publish|docker build /,
    );
  });
  it('routes only guarded main pushes and release dispatches to the mirror and holds the GHCR lock through read-back', () => {
    expect(dockerhub.on['workflow_call']?.inputs?.['main-latest']?.default).toBe(false);
    expect(dockerhub.on['workflow_dispatch']?.inputs?.['main-latest']).toBeUndefined();
    expect(preview.if).toContain('!inputs.main-latest');
    expect(mirror.if).toContain('inputs.main-latest');
    expect(mirror.if).toContain(
      "github.event_name == 'push' || github.event_name == 'workflow_dispatch'",
    );
    expect(mirror.env).toEqual({
      BUILD_ID: '${{ inputs.build-id }}',
      BUILD_NUMBER: '${{ inputs.build-number }}',
      DISPATCH_REVISION: '${{ github.event.inputs.revision }}',
    });
    expect(mirror.if).toContain("github.ref == 'refs/heads/main' && github.ref_protected");
    expect(mirror.if).toContain(
      "github.workflow_ref == 'enthouan/simplelogin-mcp/.github/workflows/release.yml@refs/heads/main'",
    );
    expect(mirror.concurrency).toEqual(release.jobs['docker']?.concurrency);
    const steps = mirror.steps!;
    const copy = steps.find((step) => step.id === 'mirror');
    expect(copy?.run).toBe('node .github/scripts/dockerhub-main.ts mirror');
    const smoke = steps.find((step) => step.run?.includes('smoke-release-image.ts'));
    expect(smoke?.if).toBe("steps.mirror.outputs.digest != ''");
    expect(smoke?.env?.['VERIFIED_DIGEST']).toBe('${{ steps.mirror.outputs.digest }}');
    expect(steps.indexOf(smoke!)).toBeGreaterThan(steps.indexOf(copy!));
  });
  it('requires explicit recovery before either manual writer can use credentials', () => {
    const flag = 'DOCKERHUB_ALLOW_MANUAL_RECOVERY';
    const steps = writer.steps!;
    const guard = steps[0]!;
    expect(guard.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(guard.env).toEqual({ ALLOW_RECOVERY: '${{ vars.DOCKERHUB_ALLOW_MANUAL_RECOVERY }}' });
    expect(guard.run).toBe('test "$ALLOW_RECOVERY" = true');
    for (const value of [undefined, '', 'false', '1', 'TRUE', 'true ', 'true']) {
      const result = spawnSync('bash', ['-e', '-c', guard.run!], {
        env: { ALLOW_RECOVERY: value },
      });
      expect(result.status).toBe(value === 'true' ? 0 : 1);
    }
    expect(JSON.stringify([release, preview, mirror])).not.toContain(flag);
    expect(JSON.stringify(writer.env)).not.toContain('secrets.');
    const writers = steps.filter((step) => JSON.stringify(step).includes('secrets.'));
    expect(writers.map((step) => step.if)).toEqual([
      undefined,
      "github.event_name == 'workflow_dispatch' && inputs.include_history",
    ]);
    expect(writers.every((step) => steps.indexOf(step) > 0)).toBe(true);
  });

  it('keeps owner credentials in the writer steps, with trusted checkout, installation and preview first', () => {
    expect(writer.environment).toBe('dockerhub');
    const steps = writer.steps!;
    const privileged = steps.filter((step) => JSON.stringify(step).includes('secrets.'));
    expect(privileged.map((step) => step.run)).toEqual([
      'node .github/scripts/dockerhub.ts exact',
      'node .github/scripts/dockerhub-history.ts publish',
    ]);
    const mainPrivileged = mirror.steps!.filter((step) =>
      JSON.stringify(step).includes('secrets.'),
    );
    expect(mainPrivileged.map((step) => step.run)).toEqual([
      'node .github/scripts/dockerhub-main.ts mirror',
    ]);
    for (const step of [...privileged, ...mainPrivileged]) {
      expect(step.env).toEqual({
        DOCKERHUB_TEMP: '${{ steps.regctl.outputs.directory }}',
        DOCKERHUB_USERNAME: '${{ secrets.DOCKERHUB_USERNAME }}',
        DOCKERHUB_TOKEN: '${{ secrets.DOCKERHUB_TOKEN }}',
        DOCKERHUB_CONFIRMED_REPOSITORY: '${{ vars.DOCKERHUB_CONFIRMED_REPOSITORY }}',
      });
    }
    expect(dockerhub.on['workflow_dispatch']?.inputs?.['include_history']?.default).toBe(false);
    expect(dockerhub.on['workflow_call']?.inputs?.['include_history']).toBeUndefined();
    const historySteps = [...preview.steps!, ...steps].filter((step) =>
      /dockerhub-history\.ts|--history/.test(step.run ?? ''),
    );
    expect(historySteps).toHaveLength(3);
    for (const step of historySteps)
      expect(step.if).toBe("github.event_name == 'workflow_dispatch' && inputs.include_history");
    expect(JSON.stringify(preview)).not.toContain('secrets.');
    for (const job of [preview, writer, mirror]) {
      const checkout = job.steps?.find((step) => step.uses?.startsWith('actions/checkout@'));
      expect(checkout?.with).toEqual({
        ref: '${{ github.sha }}',
        'fetch-depth': 0,
        'persist-credentials': false,
      });
    }
    const install = steps.find((step) => step.env?.['REGCTL_VERSION']);
    expect(install?.env).toEqual({
      REGCTL_VERSION: 'v0.11.7',
      REGCTL_SHA256: '3737fbbdd791e04e7a831640b681f3397a376498e80e2ad9b1b2d27296f239bc',
    });
    expect(install?.run).toContain('sha256sum --check --strict');
    const order = [
      steps.findIndex((step) => step.run?.includes('install --frozen-lockfile')),
      steps.indexOf(install!),
      steps.indexOf(privileged[0]!),
      steps.findIndex((step) => step.run?.includes('smoke-release-image.ts "docker.io/')),
      steps.indexOf(privileged[1]!),
    ];
    expect(order[0]).toBeGreaterThanOrEqual(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(
      preview.steps?.find((step) => step.run?.includes('smoke-release-image.ts "ghcr.io/'))?.if,
    ).toBe("github.event_name == 'workflow_dispatch'");
    expect(steps.at(-1)?.if).toBe('always()');
    const cleanup = steps.find((step) => step.run === 'rm -rf -- "$DOCKERHUB_TEMP"');
    expect(cleanup?.if).toContain('always()');
    expect(cleanup?.env?.['DOCKERHUB_TEMP']).toBe('${{ steps.regctl.outputs.directory }}');
    expect(mirror.steps).toContainEqual(install);
    expect(mirror.steps?.at(-1)).toEqual(cleanup);
  });
});
