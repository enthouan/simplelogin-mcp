# Publishing images to Docker Hub

GHCR is the primary distribution and the official MCP Registry points to its exact release tag.
The secondary destination is `docker.io/enthouan/simplelogin-mcp`. Both registries serve
`linux/amd64` and `linux/arm64` from the same index. Each exact version available in both registries
has the same digest. Both `latest` tags follow successfully published builds of protected `main`.
They can differ while Docker Hub verification is pending.

Routine publication runs unattended. The initial setup and cutover steps below apply when
enabling a destination. For a direct manual write, first
[open a manual recovery window](#open-a-manual-recovery-window).

## Enable the destination

1. Have the maintainer confirm control of the `enthouan` namespace. In Docker Hub, provision
   `enthouan/simplelogin-mcp` as **public** and verify its name and visibility signed out. A public
   404 is inconclusive about ownership. Restrict tag writers to this workflow. Docker registry tag
   updates have no cross-client compare-and-swap guarantee.
2. Configure the GitHub environment **dockerhub** with `enthouan` as its required reviewer.
   Allow self-review and disable administrator bypass. Under **Selected branches and tags**, add
   one branch rule for `main` and one tag rule for `v*.*.*`.
   Set its variable `DOCKERHUB_CONFIRMED_REPOSITORY` to `docker.io/enthouan/simplelogin-mcp` only
   after confirming ownership. The job also checks the repository through the anonymous Hub API.
3. For this personal namespace use Docker ID `enthouan` and a personal access token with
   **Read & Write** repository permission. Leave Delete and Cloud Sandboxes access disabled.
   Docker applies the token's permissions to the repositories the account can access. Choose its
   expiration when creating it. Store the Docker ID and token as the environment secrets
   `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. Transfer the token directly from Docker's
   one-time display into the protected secret.
   [Docker access tokens](https://docs.docker.com/security/access-tokens/)
4. To rotate, create a replacement with the same account and permissions, update each environment
   that uses the old token, verify the new credential during an approved copy, and revoke the old
   token in Docker Hub. For suspected exposure, deactivate it immediately, remove the affected
   secret and inspect the repository tags before permitting another write.

Apply the reviewed [overview](dockerhub-overview.md) to the Docker Hub repository description
after separate approval. If updating the public overview before a runbook rename lands on
`main`, link to the reviewed commit so the verification guide works through the cutover.
Read the rendered public overview back and open its verification link.

## Cutover from stable latest

The December 8, 2026 audit found 15 completed `release` runs on `main` within GitHub's 30-day
rerun window, from run 88 through run 103. Their build steps push GHCR `latest` directly and
still have package write permission on rerun. Run 103 closes its rerun window on January 7,
2027 at 08:14:07 Paris time. Check for newer pre-cutover runs before relying on that date.
Avoid rerunning these builds through the end of their respective windows.
[First affected run](https://github.com/enthouan/simplelogin-mcp/actions/runs/43819854627) ·
[Last run at audit](https://github.com/enthouan/simplelogin-mcp/actions/runs/48008862698) ·
[GitHub rerun rules](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)

The original `docker-hub-mirror.yml` recovery jobs could move Docker Hub `latest`. Their four
deployments used the retired `docker-hub-mirror` environment and retain that name in history.
The recorded write run `45454297405` and retry `45455605195` returned 404 through the Actions API
at audit. The current `dockerhub` environment was the only environment listed, and the
`dockerhub.yml` workflow had no runs. Before cutover, check again for any new dispatches or
stable runs with the old alias policy. Recover old copies on reviewed `main`.
[Original backfill record](https://github.com/enthouan/simplelogin-mcp/issues/153#issuecomment-7149641781) ·
[Environment migration](https://github.com/enthouan/simplelogin-mcp/pull/165)

At audit, GHCR `latest` served run 103's index
`sha256:feb9d11f195b284cfe225f13869a39fce102a52a77f95cc08d93d0a09beefb28`.
Docker Hub `latest` still served the same index as `1.0.5` in both registries,
`sha256:282b6580824c44dc1f229a9d16e7acf53201af4740ae8ca4ad7c82da4dde1a03`.
The v1.0.5 tag run predated Docker Hub automation. PR #176 was open and `v1.1.0` was untagged.
[Docker Hub tags](https://hub.docker.com/r/enthouan/simplelogin-mcp/tags) ·
[v1.0.5 tag run](https://github.com/enthouan/simplelogin-mcp/actions/runs/43820762484) ·
[v1.1.0 release PR](https://github.com/enthouan/simplelogin-mcp/pull/176)

1. Refresh the run list for both workflow paths and examine queued, waiting and in-progress
   writers. Resolve them with the owner before switching writers. Keep the former environment
   retired and withhold approval for legacy jobs that can write either alias.
2. Land the credential fix and the main publishing change on protected `main`. Use the current
   reviewer policy for the first `dockerhub / latest` job. Record its run, source revision, shared
   public index and platform digests, and native smoke result. Compare the public aliases as
   described below.
3. Refresh #176 from the new `main` and keep its release metadata in that PR. Before tagging,
   verify the exact target commit contains both changes. Inspect its `release.yml` and
   `dockerhub.yml` for the named secret mapping and exact-only release and recovery operations.
   Record the commit the annotated tag peels to after the push.
4. Approve the first genuine stable tag run and verify `dockerhub / publish` succeeds with the
   environment credentials. Record the identical public exact digests and the job's exact-only
   decision. Read both `latest` tags before and after the tag run. If a concurrent main run
   advances them, record that run as the writer. Manual backfill evidence covers the direct
   dispatch path. The genuine stable run exercises the reusable-workflow secret mapping.

For a rollback, resolve all pending writers first and use a reviewed PR. Restoring a stable digest
to Docker Hub `latest` requires a separate rollout decision and an approved registry write.

### Activate unattended publishing

Keep the current `dockerhub` reviewer until the owner authorizes a separate cutover. With the
reviewer in place, land the guard on protected `main`, verify a normal publication and collect
the [first bot publication evidence](#first-live-dependabot-validation). Confirm the verified
stable tag path uses the guarded workflow too. Merging the workflow does not change any settings.

1. Audit every workflow that can use `dockerhub`, including tags and outstanding deployments.
   Resolve queued, waiting and active writers. GitHub [reruns](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
   use the original ref and commit for up to 30 days. Never approve or rerun pre-guard writers,
   including historical copies. Keep review until unsafe runs can no longer be rerun. Use a fresh
   dispatch on reviewed `main` for recovery. Restrict tag creation to trusted releases and keep
   old tags immutable.
2. Verify that only the branch `main` and tags `v*.*.*` may deploy, administrator bypass is off,
   and the publisher secrets and confirmed destination exist only in the environment. Check that
   `DOCKERHUB_ALLOW_MANUAL_RECOVERY` is absent at environment, repository and inherited scopes.
3. With explicit authorization, remove the required reviewer and read back the restrictions.
   Normal verified stable releases and main mirrors, including trusted `release.yml` dispatches,
   can now publish unattended. Direct `dockerhub.yml` previews remain available. Its manual
   `publish=true` job fails before checkout or credential use, including for `include_history`.

[GitHub environment settings](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) ·
[Reusable workflow secrets](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows)

### Open a manual recovery window

1. Obtain owner approval for the previewed tag, commit, digest and any historical batch. Confirm
   the reviewed workflow is still on protected `main`. Check for other pending writers.
2. First restore or confirm `enthouan` as required reviewer, allow self-review, keep administrator
   bypass disabled and verify the ref rules. This also gates routine publications. Only then set
   `DOCKERHUB_ALLOW_MANUAL_RECOVERY` to the exact lowercase value `true` in **dockerhub**.
3. Submit a fresh dispatch with the reviewed inputs. Inspect its preview and approve only that
   specific writer. After completion or failure, remove the variable and confirm it is absent.
   Reject or resolve any other waiting or active manual writers before restoring the prior
   reviewer policy. Keep the reviewer if unattended publishing has yet to be authorized.

## What a main push publishes

Human merges use the normal push event. A squash by the built-in token suppresses the push
workflow. After [Dependabot policy and CI](../CONTRIBUTING.md#dependency-maintenance) pass,
the trusted workflow uses the [synchronous merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)
with the tested head and `squash`. Only a confirmed merge supplies the full resulting commit to
a [release dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)
on protected `main`. GitHub [allows this trigger with the built-in token](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow).
There is no pending auto-merge request to wait for.

The workflow validates the selected revision against first-parent history at the event commit
and verifies that commit against upstream main. The run's displayed head can be newer than the
source. Use the full revision from the Docker job summary to check the build and approval.
Under the shared lock, the workflow reuses the same commit's GHCR `latest` or looks up
`sha-<full-main-sha>`. If a stable release already owns that tag, the publisher verifies its
revision, identity, exact `X.Y.Z` digest and full graph before using `main-sha-<full-main-sha>`
for the main build, retries and promotion. The stable alias stays intact. For a prior main
build the publisher checks the original run URL, number, workflow, main branch and
successful `Built main <revision> at <digest>` step in GitHub Actions. The job re-reads the
pinned digest and verifies the entire graph. Missing run evidence, a conflicting tag or an
unverifiable graph stops recovery. Never overwrite a stable release that has claimed the SHA alias.

A new build writes the long SHA tag first. Only the current live tip can advance GHCR `latest`.
The original build number orders same-commit publications. A completed retry verifies both
public graphs without a build, tag write or new deployment. A partial retry passes the original
build ID, number, revision and pinned digest to the protected mirror after GHCR read-back.

`dockerhub / latest` shares the GHCR writer's `release-publishing-${{ github.repository }}`
concurrency group. It checks that the source revision is still on protected `main` and rechecks
GHCR `latest` immediately before copying the pinned index. A previous main run can catch up the
mirror while its digest still serves GHCR `latest`. It skips the write after GHCR promotes a
different digest. The job reads back both public aliases, verifies both complete graphs, and
exercises the digest-pinned Docker Hub image with the same offline smoke as a release.

To investigate a lagging mirror, find the `release` run that promoted the current GHCR digest
and confirm it uses the guarded workflow before retrying `dockerhub / latest`. Review the
deployment if GitHub requests it.
Use the job summaries to record both raw index and platform digests and the revision. Use the
following read-only check from a shell with regctl to verify `latest` or a shared exact tag.

```bash
(
  set -euo pipefail
  dir="$(mktemp -d)"
  trap 'rm -rf -- "$dir"' EXIT
  export DOCKER_CONFIG="$dir" REGCTL_CONFIG="$dir/regctl.json"
  regctl config set --docker-cred=false --docker-cert=false
  tag=latest
  for registry in ghcr.io docker.io; do
    regctl manifest get "$registry/enthouan/simplelogin-mcp:$tag" --format raw-body > "$dir/$registry"
    shasum -a 256 "$dir/$registry"
  done
  cmp "$dir/ghcr.io" "$dir/docker.io"
)
```

## Recover a missing main dispatch

If the merge or dispatch response was lost, inspect the PR, the merge job summary and existing
`release.yml` runs first. Confirm the actual upstream squash by `github-actions[bot]` and
match it to the tested PR. Check the Docker job summaries for that full revision, including
runs whose head SHA is newer. A failed dispatch job can still have started a release.

```bash
repo=enthouan/simplelogin-mcp
gh api "repos/$repo/pulls/$PR" --jq '{merged, actor: .merged_by.login, base: .base.ref, tested: .head.sha, squash: .merge_commit_sha}'
gh run list --repo "$repo" --workflow release.yml --branch main --limit 30 \
  --json databaseId,event,headSha,status,conclusion,url
```

If only the mirror failed and the original run uses the guarded workflow, prefer rerunning
its `dockerhub / latest` job by job ID.
Review the exact digest before approval. If dispatch is missing or a fresh recovery run is
needed, obtain authorization for that revision and run the following with `SQUASH` set to
the full confirmed merge commit. Use `release.yml` for main recovery. A direct dispatch of
`dockerhub.yml` is for exact releases only.

```bash
gh workflow run release.yml --repo enthouan/simplelogin-mcp --ref main -f revision="$SQUASH"
```

Check the resulting run URL, selected SHA, original builder and verified digest. If another
commit has taken over GHCR `latest`, leave both current aliases alone. A delayed approval
will skip a superseded copy. Do not rerun a legacy writer or dispatch old missed bot builds
to validate the new path.

### First live Dependabot validation

GitHub Actions [merged #190](https://github.com/enthouan/simplelogin-mcp/pull/190) and
[release run 110](https://github.com/enthouan/simplelogin-mcp/actions/runs/49598187870)
published the squash commit. The [Docker Hub job](https://github.com/enthouan/simplelogin-mcp/actions/runs/49598187870/job/152735411039)
verified both public tags and passed the offline MCP smoke test without a manual approval.
[Issue #181](https://github.com/enthouan/simplelogin-mcp/issues/181) records the verified digests.

For a new check, select a Dependabot squash that still owns `latest`. Record the PR, tested head,
required checks, merge run, full squash SHA, dispatch URL and original build number. Match the
Docker summary to the squash. Record the deployment URL, any approval and the offline smoke
result. If a newer build owns `latest`, verify that build separately.

From the reviewed repository root with Node 24, set `SQUASH` and `DIGEST` to the confirmed
commit and Docker job's pinned index digest. This read-only check uses anonymous pull tokens,
verifies the SHA alias and both public graphs, and prints the index and Linux platform
digests to record for **each** registry.

```bash
SQUASH="$SQUASH" DIGEST="$DIGEST" node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { PublicRegistry } from './.github/scripts/dockerhub-registry.ts';
const { SQUASH: revision, DIGEST: digest } = process.env;
const expected = { version: 'latest', revision, digest };
for (const host of ['ghcr.io', 'docker.io']) {
  const registry = new PublicRegistry(host);
  const index = await registry.mainIndex('latest');
  assert.equal(index?.revision, revision);
  assert.equal(index?.digest, digest);
  if (host === 'ghcr.io') {
    const alias = await registry.mainTag(revision);
    assert.equal(alias.index?.digest, digest);
    console.log({ tag: alias.tag });
  }
  const platforms = await registry.verify(expected);
  assert.equal(await registry.latestDigest(), digest);
  console.log({ host, revision, digest, ...platforms, runId: index.runId, runNumber: index.runNumber });
}
JS
```

Compare the two index, amd64 and arm64 digests pairwise. Match the run ID and number to the
builder. Confirm that no stable version, release alias or MCP Registry entry was published by
the dispatch. Record the results with [issue #181](https://github.com/enthouan/simplelogin-mcp/issues/181).

## What a release copies

After verifying the GHCR image, attestations and offline discovery, the release workflow passes the
index digest and source revision to `dockerhub.yml`. The read-only preview identifies the
working directory, workflow/ref, commit, digest, destination tags, current digests and planned
actions. It also records the annotated tag's Git object ID. Review it before approving the
environment deployment. The writer checks that object ID against its checkout and the remote tag
before copying. Re-creating the tag on the same commit requires a fresh preview and approval.

The writer copies from the GHCR **digest** with checksum-pinned regctl and `image copy
--force-recursive`. This follows every child of the original index, including BuildKit's
attestation manifests and their blobs. Every config, compressed layer, manifest and attestation
is read anonymously and checked against its digest and descriptor size. The verifier checks the
index and both platform identities, MIT license, MCP ownership, max-mode SLSA and SPDX evidence,
and the platform digest in each statement subject. The original provenance describes the GHCR
build. [regctl image copy](https://regclient.org/cli/regctl/image/copy/)

The native runner anonymously pulls that verified digest in a fresh Docker configuration.
MCP initialization, server name/version, the full catalog and the configured stdio health command
must pass with `--network=none`, `--pull=never` and synthetic credentials. The tool names come
from the selected commit's generated `TOOL_CATALOG.md`. Runtime evidence covers the runner's
native platform. Metadata and attestation evidence covers both architectures.

Stable tag and manual recovery jobs write exact versions. These writers share the
`dockerhub-publish-${{ github.repository }}` concurrency group.
The `registry` and `dockerhub` jobs both depend on `docker`. Read the `release-policy`, `docker`
and `registry` job conclusions when verifying primary publication. The reusable jobs appear as
`dockerhub / preview` and `dockerhub / publish`. A pending approval or failure in `publish`
has its own status.
A successful primary publication can proceed to its GitHub Release while
the maintainer recovers the secondary destination.

## Retry an interrupted copy

Inspect the job summaries and the public exact tag. For a tag that uses the guarded exact-only workflow,
rerun `dockerhub / publish` using its `databaseId` from the failed attempt. For an older workflow,
a failed preview or an implementation fix, use the recovery dispatch below.

```bash
repo=enthouan/simplelogin-mcp
gh run view "$RUN_ID" --repo "$repo" --json jobs --jq '.jobs[] | {name,databaseId,conclusion,url}'
gh run rerun "$RUN_ID" --repo "$repo" --job "$PUBLISH_JOB_ID"
```

- An absent exact tag permits one copy. An identical and complete exact tag is a verified no-op.
  If a registry-confirmed missing manifest or blob sits behind the expected index, the writer
  repairs it recursively from the same source digest and checks it again.
- A lost copy response triggers bounded public read-back. Authentication failures, malformed
  responses, conflicting identities and corrupt bytes stop the writer. After a rate limit,
  outage or unconfirmed read-back, inspect the exact tag before authorizing another Docker Hub copy.
  An exact-tag conflict requires maintainer investigation.
- Immediately before writing, the job rechecks the selected remote tag object, its commit and
  ancestry, the source digest and the exact destination tag.
- A missing or moved selected tag, missing required evidence, or a mismatched source digest ends
  recovery. Normal recovery requires the current release policy. The fixed historical backfill
  below checks each original under the policy documented for its version.

## Preview and approve a backfill

Select a genuine stable release and read its original release run's Docker/Registry summary.
Use the full commit and the verified GHCR index digest recorded there. Dispatch the workflow on
protected `main` so historical files are read only as data. The first command creates a preview
run and makes zero registry writes. It verifies the selected tag and its ancestry, metadata,
exact GHCR tag/digest, complete source graph and offline discovery.

```bash
repo=enthouan/simplelogin-mcp
gh workflow run dockerhub.yml --repo "$repo" --ref main \
  -f tag="$RELEASE_TAG" -f revision="$RELEASE_COMMIT" -f digest="$RELEASE_IMAGE_DIGEST" -f publish=false
```

Obtain explicit approval for that release, commit, digest, workflow/ref and exact tag.
[Open a manual recovery window](#open-a-manual-recovery-window) before requesting the write.
Use the same three values, inspect the new preview and approve the selected run. Close the
window even if the copy fails.

```bash
gh workflow run dockerhub.yml --repo "$repo" --ref main \
  -f tag="$RELEASE_TAG" -f revision="$RELEASE_COMMIT" -f digest="$RELEASE_IMAGE_DIGEST" -f publish=true
gh run view "$RUN_ID" --repo "$repo" --json headSha,attempt,jobs,url
```

Record the original and destination index and both platform digests, the release tag and commit,
run URL, attempt and job, anonymous graph verification, native smoke and exact-tag read-back.
For the first copy of a tag, cite the writer job that actually published it.
Record the primary jobs and the public overview separately. The initial backfill published all
16 stable versions from `0.1.0` through `1.0.5`. The retry verified
`1.0.5` and `latest` without writing to the registry. [Backfill evidence in closed issue #153](https://github.com/enthouan/simplelogin-mcp/issues/153#issuecomment-7149641781)

### Original releases through 1.0.2

The one-time backfill covers the 13 releases in the [pinned list](../.github/dockerhub-history.json).
Every entry fixes the original Git tag object, source commit, GHCR tag and index digest.
`v0.1.0` and `v0.2.0` used lightweight Git tags and included `v` in their GHCR tag.
Docker Hub uses plain numeric tags for all versions.

| Original versions | Per-platform evidence                  | Built-in health check |
| ----------------- | -------------------------------------- | --------------------- |
| 0.1.0–1.0.0       | Original SLSA provenance, no SPDX SBOM | HTTP on loopback      |
| 1.0.1–1.0.2       | Max-mode SLSA provenance and SPDX SBOM | HTTP on loopback      |
| 1.0.3 onward      | Max-mode SLSA provenance and SPDX SBOM | Stdio or HTTP         |

For each pinned image, the preview verifies both architectures, hashes every referenced object,
and checks provenance subjects against the original platform digests. The native test exercises
stdio discovery against the selected commit's complete catalog. The first five releases used
literal tool registrations before the generated catalog existed. A second network-isolated
container exercises the original HTTP health check. The writer repeats the anonymous checks
against Docker Hub. Historical copies preserve exactly the evidence the build produced.

To preview this fixed batch on protected `main`, run:

```bash
gh workflow run dockerhub.yml --repo enthouan/simplelogin-mcp --ref main \
  -f tag=v1.0.5 -f revision=810cdbaf161c085cfc7d5377d880cdd9ec92e848 \
  -f digest=sha256:282b6580824c44dc1f229a9d16e7acf53201af4740ae8ca4ad7c82da4dde1a03 \
  -f include_history=true -f publish=false
```

After approval, [open a manual recovery window](#open-a-manual-recovery-window) and use the
same inputs with `publish=true`. Close it after the attempt. The historical batch can create or
repair only the listed exact tags and the exact v1.0.5 anchor. Use regular recovery for v1.0.3
and v1.0.4. A retry verifies already completed copies before proceeding to the next tag.
