import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mainRevision, prepareMain, promoteMainLatest } from '../.github/scripts/dockerhub-main.js';
import type { MainIndex } from '../.github/scripts/dockerhub-registry.js';
import {
  type Manifest,
  lookupImage,
  lookupReleaseTags,
  prepareImage,
  repairAliases,
  validateReleaseSource,
} from '../.github/scripts/mcp-registry.js';
import { smokeArguments, verifyDiscovery } from '../.github/scripts/smoke-release-image.js';
import { TOOL_NAMES } from '../src/tools/catalog.js';

const imageName = 'ghcr.io/enthouan/simplelogin-mcp';
const manifest: Manifest = { name: 'io.github.enthouan/simplelogin-mcp', version: '1.2.3' };
const digest = `sha256:${'a'.repeat(64)}`;
const otherDigest = `sha256:${'b'.repeat(64)}`;
const revision = 'c'.repeat(40);
const officialKey = 'io.modelcontextprotocol.registry/official';

describe('GHCR main promotion', () => {
  const previousRevision = 'd'.repeat(40);
  const mainRef = 'refs/heads/main';
  const currentTip = `${revision}\t${mainRef}`;
  const changedTip = `${previousRevision}\t${mainRef}`;
  const selected = { version: 'latest' as const, revision, digest };
  const runNumber = '104';
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'enthouan/simplelogin-mcp',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: mainRef,
    GITHUB_REF_PROTECTED: 'true',
    GITHUB_WORKFLOW_REF: `enthouan/simplelogin-mcp/.github/workflows/release.yml@${mainRef}`,
    GITHUB_SHA: revision,
    GITHUB_RUN_NUMBER: runNumber,
    BUILD_ID: '1234',
    BUILD_NUMBER: runNumber,
    RELEASE_COMMIT: revision,
    RELEASE_IMAGE_DIGEST: digest,
  };
  function publication(
    previous: MainIndex | null = {
      version: 'latest',
      revision: previousRevision,
      digest: otherDigest,
      runNumber: undefined,
    },
  ) {
    const head = vi.fn(() => currentTip);
    let published = previous?.digest ?? null;
    const deps = {
      git: vi.fn((args: string[]) => {
        if (args[0] === 'rev-parse' || args[0] === 'rev-list') return revision;
        return args[0] === 'ls-remote' ? head() : '';
      }),
      hub: {
        host: 'docker.io' as const,
        verify: vi.fn().mockResolvedValue({}),
        latestDigest: vi.fn().mockResolvedValue(null),
      },
      source: {
        host: 'ghcr.io' as const,
        verify: vi.fn().mockResolvedValue({}),
        mainTag: vi.fn((sha: string): Promise<{ tag: string; index: MainIndex | null }> =>
          Promise.resolve({ tag: 'sha-' + sha, index: prior }),
        ),
        mainIndex: vi.fn((ref: string) =>
          Promise.resolve(
            ref === 'latest' ? previous : { ...selected, runNumber, runId: env.BUILD_ID },
          ),
        ),
        latestDigest: vi.fn(() => Promise.resolve(published)),
      },
      promote: vi.fn((newDigest: string) => {
        published = newDigest;
      }),
      report: vi.fn(),
      wait: vi.fn().mockResolvedValue(undefined),
    };
    return { deps, head, run: () => promoteMainLatest(env, deps) };
  }

  const retry = {
    ...env,
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    DISPATCH_REVISION: revision,
    GITHUB_RUN_NUMBER: '112',
    GITHUB_RUN_ID: '9999',
  };
  const prior = { ...selected, runNumber, runId: env.BUILD_ID };
  function originalRun() {
    const run = {
      id: 1234,
      run_number: 104,
      head_sha: revision,
      repository: { full_name: env.GITHUB_REPOSITORY },
      head_branch: 'main',
      path: '.github/workflows/release.yml',
      event: 'push',
      conclusion: 'failure',
    };
    const step = {
      name: `Built main ${revision} at ${digest}`,
      status: 'completed',
      conclusion: 'success',
    };
    const read = vi.fn((path: string) =>
      Promise.resolve(
        path === '1234'
          ? run
          : {
              total_count: 1,
              jobs: [{ name: 'docker', run_id: 1234, head_sha: run.head_sha, steps: [step] }],
            },
      ),
    );
    return { run, step, read };
  }

  it('uses the prior Actions record and original digest on duplicate dispatch, without a build, promotion or deployment', async () => {
    const { deps } = publication(prior);
    const { read } = originalRun();
    deps.hub.latestDigest.mockResolvedValue(digest);
    const existing = await prepareMain(retry, deps.git, deps.source, read);
    expect(existing).toEqual({ selected, runNumber, runId: '1234' });
    expect(read.mock.calls).toEqual([['1234'], ['1234/jobs?filter=all&per_page=100']]);
    expect(await promoteMainLatest(retry, deps)).toBeNull();
    expect(deps.promote).not.toHaveBeenCalled();
    expect(deps.source.verify).toHaveBeenCalledWith(selected);
    expect(deps.hub.verify).toHaveBeenCalledWith(selected);
  });

  it('recovers a failed Hub copy while GHCR still owns latest after a second merge', async () => {
    const { deps, head } = publication(prior);
    head.mockReturnValue(changedTip);
    const { read, run } = originalRun();
    run.event = 'workflow_dispatch';
    run.head_sha = previousRevision;
    deps.git.mockImplementation((args) => {
      if (args[0] === 'rev-parse') return previousRevision;
      if (args[0] === 'rev-list') return previousRevision + '\n' + revision;
      if (args[0] === 'ls-remote') return changedTip;
      return '';
    });
    const later = { ...retry, GITHUB_SHA: previousRevision };
    expect(await prepareMain(later, deps.git, deps.source, read)).toEqual({
      selected,
      runNumber,
      runId: '1234',
    });
    expect(await promoteMainLatest(later, deps)).toEqual(selected);
    expect(deps.promote).not.toHaveBeenCalled();
  });

  it('recovers a build by its long tag but never promotes the older of two quick merges', async () => {
    const { deps, head } = publication(null);
    const { read } = originalRun();
    deps.source.mainTag.mockResolvedValueOnce({ tag: 'sha-' + revision, index: null });
    expect(await prepareMain(retry, deps.git, deps.source, read)).toEqual({
      buildTag: imageName + ':sha-' + revision,
    });
    expect(read).not.toHaveBeenCalled();
    expect(await prepareMain(retry, deps.git, deps.source, read)).toEqual({
      selected,
      runNumber,
      runId: '1234',
    });
    expect(deps.source.mainTag).toHaveBeenCalledWith(revision);
    head.mockReturnValue(changedTip);
    expect(await promoteMainLatest(retry, deps)).toBeNull();
    expect(deps.source.verify).toHaveBeenCalledWith(selected);
    expect(deps.promote).not.toHaveBeenCalled();
    expect(deps.hub.latestDigest).not.toHaveBeenCalled();
  });

  it('builds, reuses and verifies the fallback when stable alias repair wins the lock', async () => {
    const { deps } = publication(null);
    const { read, step } = originalRun();
    const tag = 'main-sha-' + revision;
    deps.source.mainTag
      .mockResolvedValueOnce({ tag, index: null })
      .mockResolvedValue({ tag, index: prior });
    expect(await prepareMain(env, deps.git, deps.source, read)).toEqual({
      buildTag: imageName + ':' + tag,
    });
    expect(read).not.toHaveBeenCalled();
    expect(await prepareMain(retry, deps.git, deps.source, read)).toEqual({
      selected,
      runNumber,
      runId: '1234',
    });
    step.name = `Built main ${revision} at ${otherDigest}`;
    await expect(prepareMain(retry, deps.git, deps.source, read)).rejects.toThrow(
      'revision and digest',
    );
    deps.source.mainTag.mockResolvedValueOnce({ tag, index: { ...prior, digest: otherDigest } });
    await expect(promoteMainLatest(retry, deps)).rejects.toThrow('SHA tag');
    expect(deps.promote).not.toHaveBeenCalled();
    expect(await promoteMainLatest(retry, deps)).toEqual(selected);
    expect(deps.source.mainTag).toHaveBeenCalledTimes(5);
    expect(deps.source.verify).toHaveBeenCalledWith(selected);
    expect(deps.promote).toHaveBeenCalledExactlyOnceWith(digest);
  });

  it('refuses forged or incomplete build evidence instead of falling back to a rebuild', async () => {
    for (const change of [
      { path: '.github/workflows/ci.yml' },
      { head_branch: 'topic' },
      { head_sha: previousRevision },
      { event: 'pull_request' },
      { id: 1235 },
      { run_number: 103 },
      { repository: { full_name: 'other/repo' } },
    ]) {
      const { deps } = publication(prior);
      const { run, read } = originalRun();
      Object.assign(run, change);
      await expect(prepareMain(retry, deps.git, deps.source, read)).rejects.toThrow(
        'original main release run',
      );
    }
    for (const change of [
      { name: `Built main ${revision} at ${otherDigest}` },
      { name: `Built main ${previousRevision} at ${digest}` },
      { conclusion: 'skipped' },
    ]) {
      const { deps } = publication(prior);
      const { step, read } = originalRun();
      Object.assign(step, change);
      await expect(prepareMain(retry, deps.git, deps.source, read)).rejects.toThrow(
        'revision and digest',
      );
    }
    const { deps } = publication({ ...prior, runId: undefined });
    await expect(prepareMain(retry, deps.git, deps.source, originalRun().read)).rejects.toThrow(
      'original main build identity',
    );
    deps.source.mainIndex.mockRejectedValue(new Error('ambiguous 404'));
    await expect(prepareMain(retry, deps.git, deps.source, originalRun().read)).rejects.toThrow(
      'ambiguous 404',
    );
  });

  it('stops before promotion if a SHA tag, pinned graph or original build ID disagrees', async () => {
    const { deps, run } = publication(null);
    deps.source.mainTag.mockResolvedValueOnce({
      tag: 'sha-' + revision,
      index: { ...prior, digest: otherDigest },
    });
    await expect(run()).rejects.toThrow('SHA tag');
    deps.source.verify.mockRejectedValueOnce(new Error('bad provenance'));
    await expect(run()).rejects.toThrow('bad provenance');
    await expect(promoteMainLatest({ ...retry, BUILD_ID: '9999' }, deps)).rejects.toThrow(
      'workflow run',
    );
    expect(deps.promote).not.toHaveBeenCalled();
  });

  it('hands off the candidate only after confirming the public alias and source revision', async () => {
    const { deps, head, run } = publication();
    await expect(run()).resolves.toEqual(selected);
    expect(deps.git).toHaveBeenCalledWith([
      'merge-base',
      '--is-ancestor',
      previousRevision,
      revision,
    ]);
    expect(head).toHaveBeenCalledTimes(2);
    expect(deps.source.mainIndex).toHaveBeenCalledWith(digest);
    expect(deps.promote).toHaveBeenCalledExactlyOnceWith(digest);
    expect(deps.promote.mock.invocationCallOrder[0]).toBeLessThan(
      deps.source.latestDigest.mock.invocationCallOrder[0]!,
    );
    expect(deps.report.mock.calls.flat().join(' ')).toContain(revision);
  });

  it('skips if main already advanced or advances before the write', async () => {
    for (const firstTip of [currentTip, changedTip]) {
      const { deps, head, run } = publication();
      head.mockReturnValueOnce(firstTip).mockReturnValue(changedTip);
      await expect(run()).resolves.toBeNull();
      expect(deps.promote).not.toHaveBeenCalled();
    }
  });

  it('skips an older run even when the published main commit is the same', async () => {
    const { deps, run } = publication({
      ...selected,
      digest: otherDigest,
      runNumber: '105',
    });
    await expect(run()).resolves.toBeNull();
    expect(deps.promote).not.toHaveBeenCalled();
    expect(deps.report.mock.calls.flat().join(' ')).toContain('run 105 already published');
  });

  it('rechecks a matching retry and refuses to reorder a pre-cutover index for the same commit', async () => {
    const matching = publication({ ...selected, runNumber });
    await expect(matching.run()).resolves.toEqual(selected);
    expect(matching.deps.source.latestDigest).toHaveBeenCalledOnce();
    expect(matching.deps.promote).not.toHaveBeenCalled();
    const unorderable = publication({ ...selected, digest: otherDigest, runNumber: undefined });
    await expect(unorderable.run()).rejects.toThrow('has no workflow run number');
    expect(unorderable.deps.promote).not.toHaveBeenCalled();
  });

  it('fails closed on invalid run metadata or a different read-back digest', async () => {
    const wrongRun = publication(null);
    wrongRun.deps.source.mainIndex.mockResolvedValue({ ...selected, runNumber: '103' });
    await expect(wrongRun.run()).rejects.toThrow('workflow run number');
    expect(wrongRun.deps.promote).not.toHaveBeenCalled();
    const conflict = publication(null);
    conflict.deps.source.latestDigest.mockResolvedValue(otherDigest);
    await expect(conflict.run()).rejects.toThrow('Conflicting read-back for GHCR latest');
    expect(conflict.deps.report.mock.calls.flat().join(' ')).not.toContain('Verified ghcr.io');
  });
});

describe('Annotated release source policy', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0))
      rmSync(directory, { recursive: true, force: true });
  });

  function repository() {
    const directory = mkdtempSync(join(tmpdir(), 'simplelogin-release-policy-test-'));
    directories.push(directory);
    const command = (program: string, args: string[]) =>
      execFileSync(
        program,
        [
          '-c',
          'user.name=Release test',
          '-c',
          'user.email=release-test@example.invalid',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'tag.gpgsign=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    command('git', ['init', '-b', 'main']);
    command('git', ['commit', '--allow-empty', '-m', 'test release']);
    const commit = command('git', ['rev-parse', 'HEAD']).trim();
    command('git', ['update-ref', 'refs/remotes/origin/main', commit]);
    return { command, commit, env: { GITHUB_REF: 'refs/tags/v1.2.3', GITHUB_SHA: commit } };
  }

  it('accepts only full first-parent dispatch SHAs at or before the trusted checkout', () => {
    const { command, commit } = repository();
    const git = (args: string[]) => command('git', args).trimEnd();
    git(['remote', 'add', 'origin', git(['rev-parse', '--show-toplevel'])]);
    git(['switch', '-c', 'topic']);
    git(['commit', '--allow-empty', '-m', 'side branch']);
    const side = git(['rev-parse', 'HEAD']);
    git(['switch', 'main']);
    git(['merge', '--no-ff', '-m', 'newer main', 'topic']);
    const context = git(['rev-parse', 'HEAD']);
    const env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      GITHUB_REPOSITORY: 'enthouan/simplelogin-mcp',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_PROTECTED: 'true',
      GITHUB_SHA: context,
      GITHUB_WORKFLOW_REF: 'enthouan/simplelogin-mcp/.github/workflows/release.yml@refs/heads/main',
      RELEASE_COMMIT: commit,
      DISPATCH_REVISION: commit,
    };
    expect(mainRevision(env, git)).toBe(commit);
    expect(git(['rev-parse', 'HEAD'])).toBe(context);
    for (const value of [
      side,
      'main',
      commit.slice(0, 7),
      commit.toUpperCase(),
      'a'.repeat(40),
      '',
    ]) {
      expect(() =>
        mainRevision({ ...env, RELEASE_COMMIT: value, DISPATCH_REVISION: value }, git),
      ).toThrow();
    }
    for (const change of [
      { GITHUB_EVENT_NAME: 'push' },
      { GITHUB_EVENT_NAME: 'workflow_run' },
      { GITHUB_REF: 'refs/tags/v1.2.3' },
      { GITHUB_REF: 'refs/heads/topic' },
      { GITHUB_REPOSITORY: 'fork/repo' },
      { GITHUB_REF_PROTECTED: 'false' },
      { GITHUB_SHA: commit },
      { GITHUB_WORKFLOW_REF: 'other' },
      { DISPATCH_REVISION: context },
    ])
      expect(() => mainRevision({ ...env, ...change }, git)).toThrow();
  });

  it('accepts an annotated tag of the checked-out main commit, including tag-object event SHAs', () => {
    const repo = repository();
    repo.command('git', ['tag', '-a', 'v1.2.3', '-m', 'v1.2.3']);
    expect(validateReleaseSource(repo.env, repo.command)).toBe(repo.commit);
    repo.env.GITHUB_SHA = repo.command('git', ['rev-parse', 'v1.2.3']).trim();
    expect(validateReleaseSource(repo.env, repo.command)).toBe(repo.commit);
  });

  it('rejects lightweight tags', () => {
    const repo = repository();
    repo.command('git', ['tag', 'v1.2.3']);
    expect(() => validateReleaseSource(repo.env, repo.command)).toThrow('must be annotated');
  });

  it('reads fresh remote annotated stable tags, ignoring lightweight and non-stable tags', () => {
    const repo = repository();
    repo.command('git', [
      'remote',
      'add',
      'origin',
      repo.command('git', ['rev-parse', '--show-toplevel']).trim(),
    ]);
    repo.command('git', ['tag', '-a', 'v1.2.3', '-m', 'v1.2.3']);
    repo.command('git', ['tag', 'v1.2.4']);
    repo.command('git', ['tag', '-a', 'v1.2.5-rc.1', '-m', 'prerelease']);
    repo.command('git', ['tag', '-a', 'v01.2.6', '-m', 'noncanonical']);
    repo.command('git', ['tag', '-a', 'other-tag', '-m', 'not a release']);
    expect(lookupReleaseTags(repo.command)).toEqual(new Map([['1.2.3', repo.commit]]));
    repo.command('git', ['tag', '-a', 'v1.2.10', '-m', 'v1.2.10']);
    expect(lookupReleaseTags(repo.command)).toEqual(
      new Map([
        ['1.2.10', repo.commit],
        ['1.2.3', repo.commit],
      ]),
    );
  });

  it('rejects malformed, duplicate or incomplete remote tag responses', () => {
    for (const raw of [
      'truncated response',
      `${revision}\trefs/tags/v1.2.3\n${revision}\trefs/tags/v1.2.3`,
      `${revision}\trefs/tags/v1.2.3^{}`,
    ]) {
      expect(() => lookupReleaseTags(() => raw)).toThrow();
    }
    expect(lookupReleaseTags(() => '')).toEqual(new Map());
  });

  it('rejects a tagged commit outside protected main', () => {
    const repo = repository();
    repo.command('git', ['commit', '--allow-empty', '-m', 'unmerged']);
    repo.command('git', ['tag', '-a', 'v1.2.3', '-m', 'v1.2.3']);
    repo.env.GITHUB_SHA = repo.command('git', ['rev-parse', 'HEAD']).trim();
    expect(() => validateReleaseSource(repo.env, repo.command)).toThrow();
  });

  it('rejects mismatched checkout and event commits', () => {
    const repo = repository();
    repo.command('git', ['tag', '-a', 'v1.2.3', '-m', 'v1.2.3']);
    repo.command('git', ['commit', '--allow-empty', '-m', 'next']);
    const next = repo.command('git', ['rev-parse', 'HEAD']).trim();
    expect(() => validateReleaseSource(repo.env, repo.command)).toThrow('Checkout differs');
    repo.command('git', ['switch', '--detach', repo.commit]);
    expect(() => validateReleaseSource({ ...repo.env, GITHUB_SHA: next }, repo.command)).toThrow(
      'Event differs',
    );
  });
});

describe('Anonymous exact-image lookup', () => {
  function requestFor(response: Response) {
    return vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ token: 'public-pull-token' }))
      .mockResolvedValueOnce(response);
  }

  it('hashes the public raw index and uses no stored credentials', async () => {
    const raw = JSON.stringify({ manifests: [] });
    const expected = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
    const request = requestFor(
      new Response(raw, { headers: { 'docker-content-digest': expected } }),
    );
    await expect(lookupImage(manifest.version, request)).resolves.toBe(expected);
    expect(request.mock.calls[0]?.[0]).toBe(
      'https://ghcr.io/token?service=ghcr.io&scope=repository:enthouan/simplelogin-mcp:pull',
    );
    expect(request.mock.calls[0]?.[1]?.headers).toBeUndefined();
    expect(request.mock.calls[1]?.[0]).toBe(
      `https://ghcr.io/v2/enthouan/simplelogin-mcp/manifests/${manifest.version}`,
    );
    expect(request.mock.calls[1]?.[1]?.redirect).toBe('error');
  });

  it('treats only a manifest 404 as absence', async () => {
    await expect(
      lookupImage(manifest.version, requestFor(new Response('', { status: 404 }))),
    ).resolves.toBeNull();
  });

  it.each([401, 403, 429, 500, 503])('fails closed on HTTP %i', async (status) => {
    await expect(
      lookupImage(manifest.version, requestFor(new Response('', { status }))),
    ).rejects.toThrow(`HTTP ${status}`);
  });

  it.each(['null', '{}', 'invalid'])(
    'rejects malformed successful image response %s',
    async (body) => {
      await expect(lookupImage(manifest.version, requestFor(new Response(body)))).rejects.toThrow();
    },
  );

  it('rejects a digest-header mismatch and missing anonymous authorization', async () => {
    await expect(
      lookupImage(
        manifest.version,
        requestFor(
          Response.json({ manifests: [] }, { headers: { 'docker-content-digest': digest } }),
        ),
      ),
    ).rejects.toThrow('digest mismatch');
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
    await expect(lookupImage(manifest.version, request)).rejects.toThrow('anonymous GHCR token');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not mistake a failed authorization or network request for a missing image', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 404 }));
    await expect(lookupImage(manifest.version, request)).rejects.toThrow('authorization failed');
    request.mockRejectedValue(new Error('network error'));
    await expect(lookupImage(manifest.version, request)).rejects.toThrow('network error');
  });
});

describe('Exact image reuse', () => {
  function dependencies() {
    return {
      lookupImage: vi.fn<(tag: string) => Promise<string | null>>().mockResolvedValue(digest),
      lookupVersion: vi.fn<() => Promise<unknown>>().mockResolvedValue(null),
      verifyImage: vi.fn<(digest: string) => void>(),
    };
  }

  it('permits a build only when no exact image or Registry version exists', async () => {
    const deps = dependencies();
    deps.lookupImage.mockResolvedValue(null);
    await expect(prepareImage(manifest, deps)).resolves.toBeNull();
    expect(deps.verifyImage).not.toHaveBeenCalled();
  });

  it('verifies and reuses the exact image even when Registry publication has not happened', async () => {
    const deps = dependencies();
    await expect(prepareImage(manifest, deps)).resolves.toBe(digest);
    expect(deps.verifyImage).toHaveBeenCalledExactlyOnceWith(digest);
  });

  it('fails instead of rebuilding an existing but invalid image', async () => {
    const deps = dependencies();
    deps.verifyImage.mockImplementation(() => {
      throw new Error('wrong release commit');
    });
    await expect(prepareImage(manifest, deps)).rejects.toThrow('wrong release commit');
  });

  it('will not rebuild an image referenced by an already published Registry version', async () => {
    const deps = dependencies();
    deps.lookupVersion.mockResolvedValue({
      server: manifest,
      _meta: { [officialKey]: { status: 'active' } },
    });
    deps.lookupImage.mockResolvedValue(null);
    await expect(prepareImage(manifest, deps)).rejects.toThrow('do not rebuild');
  });

  it.each(['deleted', 'conflict', 'unavailable'])(
    'stops before the image build on Registry %s',
    async (scenario) => {
      const deps = dependencies();
      if (scenario === 'unavailable') deps.lookupVersion.mockRejectedValue(new Error('HTTP 503'));
      else
        deps.lookupVersion.mockResolvedValue({
          server: scenario === 'conflict' ? { ...manifest, description: 'different' } : manifest,
          _meta: { [officialKey]: { status: scenario === 'deleted' ? 'deleted' : 'active' } },
        });
      await expect(prepareImage(manifest, deps)).rejects.toThrow();
      expect(deps.lookupImage).not.toHaveBeenCalled();
    },
  );
});

describe('Release alias recovery', () => {
  const shaTag = `sha-${revision}`;
  function dependencies(initial: Record<string, string> = {}, currentVersion = '1.2.2') {
    const releaseTags = vi.fn(() => new Map([[manifest.version, revision]]));
    const aliases = new Map(Object.entries(initial));
    const lookup = vi.fn((tag: string) => Promise.resolve(aliases.get(tag) ?? null));
    const identity = vi.fn(() => ({ version: currentVersion, revision }));
    const command = vi.fn((program: string, args: string[]) => {
      expect(program).toBe('docker');
      expect(args.slice(0, 3)).toEqual(['buildx', 'imagetools', 'create']);
      expect(args.at(-1)).toBe(`${imageName}@${digest}`);
      for (let i = 3; i < args.length - 1; i += 2) {
        expect(args[i]).toBe('--tag');
        const tag = args[i + 1]!.slice(imageName.length + 1);
        expect(tag).not.toBe(manifest.version);
        aliases.set(tag, digest);
      }
      return '';
    });
    return { releaseTags, lookup, identity, command, aliases };
  }

  it('repairs both missing aliases using one carbon copy of the verified index', async () => {
    const deps = dependencies();
    await repairAliases(manifest, digest, revision, deps);
    expect(deps.command).toHaveBeenCalledTimes(1);
    expect(deps.aliases).toEqual(
      new Map([
        [shaTag, digest],
        ['1.2', digest],
      ]),
    );
  });

  it('does nothing when all aliases already match', async () => {
    const deps = dependencies({ [shaTag]: digest, '1.2': digest });
    await repairAliases(manifest, digest, revision, deps);
    expect(deps.command).not.toHaveBeenCalled();
    expect(deps.identity).not.toHaveBeenCalled();
  });

  it('advances an older minor alias but preserves a newer one on an old release rerun', async () => {
    for (const current of ['1.2.2', '1.2.4', '1.2.100000000000000000000']) {
      const deps = dependencies({ '1.2': otherDigest }, current);
      await repairAliases(manifest, digest, revision, deps);
      expect(deps.aliases.get(shaTag)).toBe(digest);
      expect(deps.aliases.get('1.2')).toBe(current === '1.2.2' ? digest : otherDigest);
    }
  });

  it.each(['1.2.4', '1.2.10', '1.2.100000000000000000000'])(
    'leaves missing or stale minor aliases to the newer remote release %s',
    async (newer) => {
      const initialAliases: Record<string, string>[] = [{}, { '1.2': otherDigest }];
      for (const initial of initialAliases) {
        const deps = dependencies(initial);
        deps.releaseTags.mockReturnValue(
          new Map([
            [manifest.version, revision],
            [newer, 'd'.repeat(40)],
          ]),
        );
        await repairAliases(manifest, digest, revision, deps);
        expect(deps.aliases.get(shaTag)).toBe(digest);
        expect(deps.aliases.get('1.2')).toBe(initial['1.2']);
        expect(deps.lookup).not.toHaveBeenCalledWith('1.2');
        expect(deps.releaseTags).toHaveBeenCalledTimes(1);
        expect(deps.command.mock.calls[0]?.[1]).toEqual([
          'buildx',
          'imagetools',
          'create',
          '--tag',
          `${imageName}:${shaTag}`,
          `${imageName}@${digest}`,
        ]);
      }
    },
  );

  it('ignores other minor lines, older tags and noncanonical versions for minor ownership', async () => {
    const deps = dependencies();
    deps.releaseTags.mockReturnValue(
      new Map([
        [manifest.version, revision],
        ...['1.2.2', '1.3.0', '2.2.10', '1.2.4-rc.1', '1.2.04'].map(
          (version) => [version, revision] as const,
        ),
      ]),
    );
    await repairAliases(manifest, digest, revision, deps);
    expect(deps.aliases.get('1.2')).toBe(digest);
  });

  it.each([undefined, 'd'.repeat(40)])(
    'stops before alias reads or writes if the remote release tag is missing or moved (%s)',
    async (remoteRevision) => {
      const deps = dependencies();
      deps.releaseTags.mockReturnValue(
        new Map(remoteRevision ? [[manifest.version, remoteRevision]] : []),
      );
      await expect(repairAliases(manifest, digest, revision, deps)).rejects.toThrow(
        'different remote commit',
      );
      expect(deps.lookup).not.toHaveBeenCalled();
      expect(deps.command).not.toHaveBeenCalled();
    },
  );

  it('fails closed when remote release tags cannot be read', async () => {
    const deps = dependencies();
    deps.releaseTags.mockImplementation(() => {
      throw new Error('remote unavailable');
    });
    await expect(repairAliases(manifest, digest, revision, deps)).rejects.toThrow(
      'remote unavailable',
    );
    expect(deps.lookup).not.toHaveBeenCalled();
    expect(deps.command).not.toHaveBeenCalled();
  });

  it('recovers a partial alias push and handles the same-commit main image', async () => {
    const deps = dependencies({ [shaTag]: otherDigest, '1.2': digest }, 'latest');
    await repairAliases(manifest, digest, revision, deps);
    expect(deps.aliases.get(shaTag)).toBe(digest);
    expect(deps.command.mock.calls[0]?.[1]).toEqual([
      'buildx',
      'imagetools',
      'create',
      '--tag',
      `${imageName}:${shaTag}`,
      `${imageName}@${digest}`,
    ]);
  });

  it.each(['1.2.3', '1.3.1', 'latest', '1.2.4-rc.1'])(
    'refuses conflicting or invalid minor version %s before any write',
    async (current) => {
      const deps = dependencies({ '1.2': otherDigest }, current);
      await expect(repairAliases(manifest, digest, revision, deps)).rejects.toThrow();
      expect(deps.command).not.toHaveBeenCalled();
    },
  );

  it('does not overwrite a commit alias owned by another revision or release', async () => {
    const deps = dependencies({ [shaTag]: otherDigest }, 'latest');
    deps.identity.mockReturnValue({ version: 'latest', revision: 'd'.repeat(40) });
    await expect(repairAliases(manifest, digest, revision, deps)).rejects.toThrow(
      'different source',
    );
    deps.identity.mockReturnValue({ version: manifest.version, revision });
    await expect(repairAliases(manifest, digest, revision, deps)).rejects.toThrow(
      'conflicts with a release',
    );
    expect(deps.command).not.toHaveBeenCalled();
  });

  it('fails on an ambiguous read without writing and on unconfirmed copy without rewriting', async () => {
    const deps = dependencies();
    deps.lookup.mockRejectedValueOnce(new Error('HTTP 503'));
    await expect(repairAliases(manifest, digest, revision, deps)).rejects.toThrow('HTTP 503');
    expect(deps.command).not.toHaveBeenCalled();
    deps.lookup.mockResolvedValue(null);
    await expect(repairAliases(manifest, digest, revision, deps)).rejects.toThrow('not confirmed');
    expect(deps.command).toHaveBeenCalledTimes(1);
  });
});

describe('Offline release image smoke contract', () => {
  it('runs the immutable image with synthetic credentials, no networking and no health override', () => {
    const args = smokeArguments(`${imageName}@${digest}`, 'unique-smoke-name');
    expect(args).toContain('--network=none');
    expect(args).toContain('--pull=never');
    expect(args).toContain('SL_API_KEY=registry-smoke-not-a-real-key');
    expect(args).not.toContain('--no-healthcheck');
    expect(args.at(-1)).toBe(`${imageName}@${digest}`);
    expect(() => smokeArguments(`${imageName}:latest`, 'test')).toThrow('immutable');
  });

  it('requires the exact server identity and entire tool catalog without missing, extra or duplicate tools', () => {
    const info = { name: 'simplelogin-mcp', version: manifest.version };
    expect(() => verifyDiscovery(info, [...TOOL_NAMES].reverse(), manifest.version)).not.toThrow();
    for (const tools of [
      TOOL_NAMES.slice(1),
      [...TOOL_NAMES, 'unexpected'],
      [...TOOL_NAMES, TOOL_NAMES[0]!],
    ]) {
      expect(() => verifyDiscovery(info, tools, manifest.version)).toThrow('catalog mismatch');
    }
    expect(() =>
      verifyDiscovery({ ...info, version: '0.0.0' }, TOOL_NAMES, manifest.version),
    ).toThrow('identity mismatch');
    expect(() => verifyDiscovery(undefined, TOOL_NAMES, manifest.version)).toThrow(
      'identity mismatch',
    );
  });
});
