---
name: simplelogin-mcp-release
description: Release workflow for enthouan/simplelogin-mcp. Use when preparing, reviewing, tagging, publishing, or verifying a simplelogin-mcp version release, including version/changelog updates, protected-branch PR flow, GitHub Release creation, GHCR image verification, milestone closure, and release-readiness checks.
---

# simplelogin-mcp Release

Use this skill to release `enthouan/simplelogin-mcp` without skipping protected-branch, version,
tag, GitHub Release, container publication, or roadmap housekeeping steps.

## Release Rules

- Never push directly to `main`; the branch is protected. Use a PR and wait for the required
  `check` status.
- Never merge a PR unless the user explicitly approves merging that specific PR. Passing checks,
  GitHub review approval, or a release request is not enough by itself.
- Release PR merge approval covers the primary release publications. After the approved release PR
  is merged, continue through tag push, workflow/GHCR verification, GitHub Release creation, and
  milestone closure for that exact version without asking for a second publish approval.
- Stable release tags also publish the committed `server.json` to the official MCP Registry after
  Docker succeeds. This normal automated publication is covered by the same release approval.
  The Registry job uses GitHub Actions OIDC; do not start a device login or add a publishing secret.
- Keep the `dockerhub` reviewer until the separately authorized
  [unattended publishing cutover](../../../docs/dockerhub.md#activate-unattended-publishing).
  Confirm namespace ownership and environment setup. Review the digest, ref and intended tag before
  approving any protected job. Overview publication and historical
  backfills each require explicit approval. Follow [the Docker Hub publishing runbook](../../../docs/dockerhub.md).
- Use branch names like `release-v0.3.0`; the branch name intentionally includes `v` to match
  the tag and PR title.
- Use the PR title and squash commit subject `vX.Y.Z`, with no `release` suffix. GitHub can derive
  the squash commit subject from the PR title, so the PR title must not be `Prepare vX.Y.Z release`.
- Tag only after the release PR is merged to `main`, and tag the fetched `origin/main` merge commit.
- Use annotated tags with the message exactly `vX.Y.Z`.
- Do not rewrite `main`, force-push, delete/move a published tag, or replace a GitHub Release
  without explicit user approval.
- If a bad commit subject is already merged and tagged, explain that fixing it requires rewriting
  protected `main` and moving the tag; do not attempt that by default.

## Readiness Audit

Start from current live state:

```bash
git fetch --all --tags --prune
git status --short --branch
git log --oneline --decorate -n 10 origin/main
gh issue list --repo enthouan/simplelogin-mcp --state all --limit 200 \
  --json number,title,state,milestone,projectItems,url
gh api repos/enthouan/simplelogin-mcp/milestones --paginate \
  --jq '.[] | {number,title,state,open_issues,closed_issues,description}'
gh pr list --repo enthouan/simplelogin-mcp --state open --json number,title,url,isDraft
gh run list --repo enthouan/simplelogin-mcp --branch main --limit 10 \
  --json databaseId,name,headSha,status,conclusion,createdAt,url
```

Use the shared skill's scoped milestone query. Resolve open delivery issues before tagging and
track any designated publication issues through the final verification. Check current releases:

```bash
gh release list --repo enthouan/simplelogin-mcp --limit 20
git tag --sort=-v:refname | head -20
```

## Version Prep

Use the [shared release skill (v0.1.0)](https://github.com/enthouan/skills-mcp/blob/v0.1.0/release/SKILL.md)
and its [complete release example](https://github.com/enthouan/skills-mcp/blob/v0.1.0/release/references/release-notes-example.md).

For `vX.Y.Z`, update only release metadata unless the requested release needs other changes:

- `package.json`: set `"version": "X.Y.Z"`.
- `CHANGELOG.md`: move the pending entries into `## vX.Y.Z` immediately below a fresh,
  empty `## Unreleased`. Link relevant published guides by name and verify each contributing PR
  has merged. Preserve previously published sections.
- `README.md`: update the `/health` example to `X.Y.Z`.
- `src/version.ts`: update any version example comment if it would otherwise look stale.
- `server.json`: create or update the official MCP Registry manifest for `X.Y.Z`, keeping
  `name` as `io.github.enthouan/simplelogin-mcp` and pointing the OCI package identifier at
  `ghcr.io/enthouan/simplelogin-mcp:X.Y.Z`. Do not point a root manifest at an older image that
  lacks `io.modelcontextprotocol.server.name`.

The runtime version comes from `package.json`. Smoke-test the compiled server and
[build the candidate source archive](../../../docs/release-process.md#build-the-candidate-source-archive) before tagging.

## Validation

Run the full local gate before opening or merging the release PR:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm build
pnpm test
pnpm format:check
test -f .env || cp .env.example .env
SL_API_KEY=compose-validation docker compose --env-file .env.example config --no-env-resolution --quiet
SL_API_KEY=compose-validation docker compose --env-file .env.example -f docker-compose.local.yml config --no-env-resolution --quiet
curl -fsSL https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json \
  -o /tmp/mcp-server.schema.json
pnpm dlx ajv-cli validate --strict=false -s /tmp/mcp-server.schema.json -d server.json
```

If local `pnpm test` fails with a Rolldown native binding/code-signing error on macOS, rerun through
the bundled Codex Node runtime before treating it as a repo failure:

```bash
PATH=/Users/enthouan/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$PATH \
  /opt/homebrew/bin/pnpm test
```

Smoke-test the compiled runtime:

```bash
SL_API_KEY=sl-test TRANSPORT=http HOST=127.0.0.1 PORT=34712 node dist/index.js &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true' EXIT

for _ in 1 2 3 4 5; do
  curl -fsS http://127.0.0.1:34712/health && break
  sleep 1
done
curl -fsS http://127.0.0.1:34712/health | grep "\"version\":\"X.Y.Z\""

kill "$server_pid"
wait "$server_pid" 2>/dev/null || true
trap - EXIT

SL_API_KEY=sl-test TRANSPORT=http HOST=0.0.0.0 PORT=34713 node dist/index.js &
guard_pid=$!
sleep 2
if kill -0 "$guard_pid" 2>/dev/null; then
  kill "$guard_pid"
  wait "$guard_pid" 2>/dev/null || true
  echo "expected non-loopback exposure refusal" >&2
  exit 1
fi
wait "$guard_pid" || true
```

Expected results:

- `/health` reports the target version.
- `HOST=0.0.0.0` without `MCP_AUTH_TOKEN` exits with the non-loopback exposure refusal.
- Stop the temporary loopback server and verify the port is free before continuing.

## PR Path

Create the release branch from fetched `origin/main`:

```bash
git switch --detach origin/main
git switch -c release-vX.Y.Z
git add CHANGELOG.md README.md package.json src/version.ts server.json registry/docker-mcp/server.yaml
git commit -m "vX.Y.Z"
git push -u origin HEAD
```

Open the PR with:

- title: `vX.Y.Z`
- milestone: target milestone, for example `simplelogin-mcp 0.3`
- labels: `codex`, `documentation`, `area:docs`, and `area:docker`
- project: add to the `simplelogin-mcp` GitHub Project
- validation: list portable commands only, without machine-local PATH prefixes unless needed to
  explain the Rolldown workaround

Wait for PR checks, then report the result and stop unless the user explicitly approves merging
that PR:

```bash
gh pr checks <pr-number> --repo enthouan/simplelogin-mcp --watch
```

Only after the user explicitly approves merging the specific PR and checks pass, merge through the
protected-branch path:

```bash
gh pr ready <pr-number> --repo enthouan/simplelogin-mcp
gh pr merge <pr-number> --repo enthouan/simplelogin-mcp --squash --delete-branch \
  --subject "vX.Y.Z"
```

Verify the merged PR is Done in the project before tagging.

After the merge, verify the main-branch state, then continue directly to
Tag And Publish. Do not pause for a second approval before pushing the release
tag, creating the GitHub Release, or closing the milestone.

## Tag And Publish

Run this immediately after the approved release PR is merged and the merged PR
is verified as Done in the project. The prior merge approval covers the normal
release-side effects for the exact `vX.Y.Z`: tag push, GHCR publish
verification, GitHub Release creation, and milestone closure.

For primary publication, stop and ask for explicit approval when a corrective action would rewrite
history or replace published release state, such as moving/deleting a tag,
force-pushing, rewriting `main`, or replacing an existing GitHub Release.

Fetch the merged main commit and ensure the tag does not already exist:

```bash
git fetch origin main --tags --prune
git show origin/main:package.json | sed -n '1,8p'
git show origin/main:CHANGELOG.md | sed -n '1,40p'
git tag --list "vX.Y.Z"
```

Verify the exact commit you will tag contains the named `dockerhub` secret mapping and the exact-only
stable workflow. Inspect both publishing workflows at that commit. When adopting the main mirror,
complete the [Docker Hub cutover](../../../docs/dockerhub.md#cutover-from-stable-latest) first.

Create and push the tag:

```bash
git tag -a vX.Y.Z origin/main -m "vX.Y.Z"
git push origin vX.Y.Z
```

Watch release workflows for both the merged `main` push and the tag push. The main workflow
publishes `sha-<full-main-sha>` to GHCR (or `main-sha-<full-main-sha>` when the stable release
already owns the alias) and promotes the current verified build to `latest` on
both registries. The tag workflow publishes `X.Y.Z`, moving minor `X.Y` and
`sha-<full-main-sha>` on GHCR and the exact `X.Y.Z` on Docker Hub.

```bash
gh run list --repo enthouan/simplelogin-mcp --limit 10 \
  --json databaseId,name,headBranch,headSha,status,conclusion,event,createdAt,url
gh run view <main-release-run-id> --repo enthouan/simplelogin-mcp --json jobs \
  --jq '.jobs[] | {name,status,conclusion,url}'
gh run view <tag-release-run-id> --repo enthouan/simplelogin-mcp --json jobs \
  --jq '.jobs[] | {name,status,conclusion,url}'
```

Report the main run's `dockerhub / latest` alongside the promoted digest and revision, and the tag
run's `dockerhub / preview` and `dockerhub / publish` alongside the exact tag digest. When Docker
Hub fails or waits for approval, continue the primary release after its jobs and read-backs pass.
Never rerun pre-guard writers. Retry a guarded main mirror while GHCR `latest` still serves its
source digest. For an exact release, retry the guarded tag run's `dockerhub / publish` by job ID
or use a [reviewed recovery window](../../../docs/dockerhub.md#open-a-manual-recovery-window)
for direct writes from protected `main`, including `include_history`. Record each authorized copy,
its public index and platform digests, original attestations and native offline discovery. [Docker Hub recovery](../../../docs/dockerhub.md#retry-an-interrupted-copy)
Closed issue #153 documents the original backfill, verified retry and public overview.
[Backfill evidence](https://github.com/enthouan/simplelogin-mcp/issues/153#issuecomment-7149641781)
The manual `include_history` option is scoped to the 13 pinned originals through v1.0.2 and
requires the v1.0.5 recovery inputs. Verify the historical evidence and exact-tag decisions
against the [original-image table](../../../docs/dockerhub.md#original-releases-through-102).

The tag workflow must include a successful `registry` job for the exact release. Before any image
push, the read-only policy job validates version alignment, annotated tag identity, checkout/event
commit agreement, and protected-main ancestry. The Docker job reuses an existing exact image only
after anonymous source/version, runtime configuration and per-platform trust verification. New
builds push only the exact version first. Both new and reused images must pass an offline,
digest-pinned MCP initialization, version, full tool-catalog and stdio health-check smoke on the
runner's native platform before aliases or Registry metadata are published. This does not replace
the per-platform provenance/SBOM checks or claim runtime testing of both architectures.

Image writers are serialized with queued pending runs. Convenience aliases are copied from the
verified index without rebuilding. Immediately before alias writes, fresh remote annotated tags
must still contain the current tag at the verified commit. An older retry preserves a newer minor
alias and never repairs a missing or stale minor alias owned by a newer release tag; retry the
newer release to repair that alias. The Registry job
anonymously rechecks the Docker job digest and image trust metadata, publishes once, and verifies
the exact active Registry payload. An identical already-published version is skipped safely;
older releases need not be marked latest. Inspect the version URL, source commit and image digest
in the job summary.
If only Registry publication failed, inspect the exact entry and re-run only that failed job as
described in `docs/release-process.md`. Future tags containing the image-reuse guard can safely
recover full workflow reruns, including incomplete aliases, but historical workflows without this
guard must not be rerun because they can replace existing images. Stop on immutable metadata or
image conflicts, inactive entries, or missing trust evidence; do not overwrite, change status, or
blindly retry.

Verify image tags before creating the GitHub Release. Capture each raw index once, derive its
immutable digest from those exact bytes, and pin every attestation lookup to that digest. The helper
prints the index and platform-manifest digests and fails unless both supported platforms have
max-mode provenance and an SPDX SBOM:

```bash
verify_image_trust() (
  set -euo pipefail
  image_ref="$1"
  manifest_output="$(mktemp -d)"
  trap 'rm -rf "$manifest_output"' EXIT
  manifest_file="$manifest_output/index.json"

  docker buildx imagetools inspect "$image_ref" --raw > "$manifest_file"
  index_digest="sha256:$(openssl dgst -sha256 -r "$manifest_file" | awk '{print $1}')"
  pinned_image="${image_ref%@*}@$index_digest"
  printf '%s\n' "$index_digest" | grep -Eq '^sha256:[0-9a-f]{64}$'
  printf '%s\n' "$index_digest"
  jq -e '
    .annotations["io.modelcontextprotocol.server.name"]
      == "io.github.enthouan/simplelogin-mcp"
  ' "$manifest_file"
  jq -e '
    [.manifests[]
      | select(.platform.os == "linux")
      | select(.platform.architecture == "amd64" or .platform.architecture == "arm64")]
    | length == 2
  ' "$manifest_file"
  jq -r '
    .manifests[]
    | select(.platform.os == "linux")
    | select(.platform.architecture == "amd64" or .platform.architecture == "arm64")
    | [.platform.os + "/" + .platform.architecture, .digest]
    | @tsv
  ' "$manifest_file"

  for platform in linux/amd64 linux/arm64; do
    docker buildx imagetools inspect "$pinned_image" \
      --format "{{json (index .Provenance \"$platform\").SLSA}}" \
      | jq -e '
        type == "object" and length > 0
        and (
          (.buildDefinition.internalParameters.buildConfig
            | type == "object" and length > 0)
          or (.buildConfig | type == "object" and length > 0)
        )
      '
    docker buildx imagetools inspect "$pinned_image" \
      --format "{{json (index .SBOM \"$platform\").SPDX}}" \
      | jq -e '
        .SPDXID == "SPDXRef-DOCUMENT"
        and (.spdxVersion | startswith("SPDX-"))
      '
  done
)

verify_image_trust ghcr.io/enthouan/simplelogin-mcp:latest
verify_image_trust ghcr.io/enthouan/simplelogin-mcp:X.Y.Z
verify_image_trust ghcr.io/enthouan/simplelogin-mcp:X.Y
verify_image_trust ghcr.io/enthouan/simplelogin-mcp:sha-<full-main-sha>
```

Run all four checks after the main and tag Docker jobs succeed. `latest` verifies the main publication.
`X.Y.Z` and `X.Y` verify the tag publication. The `sha-<full-main-sha>` tag ties the
evidence to the source commit. Record every resolved index and platform digest. Do not create the
GitHub Release if any platform is missing max provenance or its native SPDX SBOM.
After the Docker Hub jobs succeed, compare anonymous public index digests for `latest` and for
the exact release in both registries. [Public digest comparison](../../../docs/dockerhub.md#what-a-main-push-publishes)

Create the GitHub Release after the primary tag jobs, GHCR image checks and exact Registry read-back pass.
Use the exact tag as the title. Follow the [GitHub Release procedure](../../../docs/release-process.md#github-release)
to assemble the tagged changelog, Installation and Verification sections before running `gh release create`.
Use the verified GHCR digest and source revision from the tag run. Record Docker Hub as available
only after public digest verification, or pending while its enabled publication awaits completion.

## Final Verification

Check the published body, zero uploaded assets, and both automatic source downloads using the
[release runbook](../../../docs/release-process.md#github-release). Verify image tags, milestone and worktree state:

```bash
gh release view vX.Y.Z --repo enthouan/simplelogin-mcp \
  --json tagName,name,isDraft,isPrerelease,publishedAt,url
gh api repos/enthouan/simplelogin-mcp/milestones --paginate \
  --jq '.[] | select(.title == "simplelogin-mcp X.Y")'
git status --short --branch
```

Close the release milestone after its required work and primary publications are verified:

```bash
gh api -X PATCH repos/enthouan/simplelogin-mcp/milestones/<number> -f state=closed
```

Report the PR URL, merge SHA, release URL, GHCR digest, validation commands, and any warnings. Note
the known GitHub Actions Node.js 20 deprecation warning if the Docker actions still emit it.
