# Release Process

This is the public maintainer checklist for publishing `simplelogin-mcp`. The repository uses a
protected `main` branch, pull-request validation, semver tags, GitHub Releases, and GHCR images.
Stable release tags also publish the matching `server.json` to the official MCP Registry after the
tagged Docker image is published and verified.
The [Docker Hub publishing workflow](dockerhub.md) copies the verified stable image.
The current reviewer remains in place until a separately authorized
[unattended publishing cutover](dockerhub.md#activate-unattended-publishing).

The durable [image trust policy](registry-readiness.md#supply-chain-and-image-trust) requires every
future image published from `main` or a semver tag to carry explicit max-mode BuildKit SLSA
provenance and a native BuildKit SPDX SBOM. It does not generate a separate GitHub artifact
attestation or Cosign signature. Historical `v1.0.0` remains provenance-only and must not be
republished to backfill an SBOM.

## Release Inputs

Before preparing a release:

- Confirm that stable release tags are restricted to trusted release actors in GitHub repository
  rulesets. Repository settings are not installed by the workflow; configure them only with owner
  approval. Before provisioning publishing jobs, the workflow checks version alignment, annotated
  tag identity, the exact checked-out/event commit, and protected-main ancestry.
- Confirm the target milestone has no remaining required issues.
- Confirm the intended version number, for example `vX.Y.Z`.
- Review [CHANGELOG.md](../CHANGELOG.md) and make sure `## Unreleased` describes the changes that
  will ship.
- Fetch current repository state:

```bash
git fetch --all --tags --prune
git status --short --branch
gh issue list --repo enthouan/simplelogin-mcp --state all --limit 200 \
  --json number,title,state,milestone,url
gh release list --repo enthouan/simplelogin-mcp --limit 20
```

## Prepare The Release Pull Request

Create the release branch from fetched `origin/main`:

```bash
git switch --detach origin/main
git switch -c release-vX.Y.Z
```

Update release metadata:

- [package.json](../package.json): set `"version"` to `X.Y.Z`.
- [CHANGELOG.md](../CHANGELOG.md): move the pending entries into `## vX.Y.Z` immediately below
  an empty `## Unreleased`. Follow the [release skill](../.agents/skills/simplelogin-mcp-release/SKILL.md#version-prep)
  and confirm the linked PRs have merged before tagging.
- [README.md](../README.md): update versioned examples such as `/health` output and pinned GHCR
  image tags when they should point at the new release.
- `server.json`: create or update the official MCP Registry manifest for the target version only;
  set the top-level version and GHCR image tag to `X.Y.Z` so the manifest points at the semver image
  produced by the release workflow. Omit the package-level `version` for OCI packages because the
  official Registry requires the version in the image identifier. Do not carry a root manifest for
  an older image that lacks the MCP ownership annotation.
- [registry/docker-mcp/server.yaml](../registry/docker-mcp/server.yaml): update the staged Docker
  MCP Registry image tag and source commit if preparing a public registry submission.

Run the local validation gate:

```bash
pnpm install --frozen-lockfile
pnpm test:workflow-pinning
pnpm typecheck
pnpm lint
pnpm build
pnpm test
pnpm website:check
pnpm format:check
pnpm pack --dry-run --json
SL_API_KEY=compose-validation docker compose --env-file .env.example config --no-env-resolution --quiet
SL_API_KEY=compose-validation docker compose --env-file .env.example -f docker-compose.local.yml config --no-env-resolution --quiet
SL_API_KEY=compose-validation docker compose --env-file .env.example -f docker-compose.local.yml build
actionlint .github/workflows/*.yml
git diff --check
```

Confirm that the publishing build in `.github/workflows/release.yml` still explicitly sets
`provenance: mode=max` and `sbom: true`. The workflow tests enforce that policy, but the workflow
must also be reviewed semantically for secrets passed as public build arguments. Max provenance
can disclose build-argument values; use BuildKit secret mounts for secrets.

Where Docker is available, validate attestation generation without publishing. Use the local
exporter because the pull-request workflow's `cacheonly` exporter creates no build output and
cannot prove that attestations were generated or persisted:

```bash
verify_local_image_trust() (
  set -e
  trust_output="$(mktemp -d)"
  trap 'rm -rf "$trust_output"' EXIT

  docker buildx build \
    --platform linux/amd64 \
    --provenance=mode=max \
    --sbom=true \
    --output "type=local,dest=$trust_output" \
    .

  test -s "$trust_output/provenance.json"
  test -s "$trust_output/sbom.spdx.json"
  jq -e '
    (.predicateType | startswith("https://slsa.dev/provenance/"))
    and (
      (.predicate.buildDefinition.internalParameters.buildConfig
        | type == "object" and length > 0)
      or (.predicate.buildConfig | type == "object" and length > 0)
    )
  ' \
    "$trust_output/provenance.json"
  jq -e '(.SPDXID // .predicate.SPDXID) == "SPDXRef-DOCUMENT"' \
    "$trust_output/sbom.spdx.json"
)

verify_local_image_trust
```

Review `provenance.json` for the expected BuildKit builder, source, and build parameters and confirm
that it contains no credential or sensitive build-argument value. The local exporter validates
the attestation content without pushing, but only post-publish registry inspection can prove that
the attestations are attached to the released multi-platform index.

Before a release candidate is approved, run a redacted full-history secret scan across every fetched
branch and tag with an approved Gitleaks binary. Do not silently substitute a current-tree scan:

```bash
gitleaks git --redact --log-opts="--all --full-history" .
```

Stop on a credible finding and report it privately without reproducing the secret value.

When official MCP Registry metadata changes, also validate `server.json` against the current MCP
Registry schema and inspect the live Registry. Earlier published versions are expected; the exact
target version must be absent or already active with identical metadata:

```bash
curl -fsSL https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json \
  -o /tmp/mcp-server.schema.json
pnpm dlx ajv-cli validate --strict=false -s /tmp/mcp-server.schema.json -d server.json
curl -fsSL 'https://registry.modelcontextprotocol.io/v0.1/servers?search=simplelogin'
curl -sS -i 'https://registry.modelcontextprotocol.io/v0.1/servers/io.github.enthouan%2Fsimplelogin-mcp/versions/X.Y.Z'
```

Open a pull request titled exactly `vX.Y.Z`. Include the validation commands and results in the PR
description. Do not push release metadata directly to `main`.

### Build the candidate source archive

Build the reviewed candidate from a clean Git archive before tagging, using the same Node and pnpm
versions as the [Local stdio](https://simplelogin-mcp.com/getting-started/stdio/) guide. From the
repository root, set `RELEASE_COMMIT` to its full commit SHA.

```bash
(
  set -euo pipefail
  source_dir=$(mktemp -d)
  trap 'rm -rf "$source_dir"' EXIT
  git archive "$RELEASE_COMMIT" | tar -x -C "$source_dir"
  cd "$source_dir"
  pnpm install --filter simplelogin-mcp --frozen-lockfile
  pnpm build
  test -s dist/index.js
)
```

## Merge And Tag

Only after the owner explicitly approves merging that specific release PR and its required checks
pass, merge it through the protected-branch flow. Fetch the merged `main` commit before tagging:

```bash
git fetch origin main --tags --prune
git show origin/main:package.json | sed -n '1,12p'
git show origin/main:CHANGELOG.md | sed -n '1,80p'
git tag --list "vX.Y.Z"
```

Create an annotated semver tag on the fetched `origin/main` commit and push it:

```bash
git tag -a vX.Y.Z origin/main -m "vX.Y.Z"
git push origin vX.Y.Z
```

Do not move or replace a published tag without an explicit corrective-release decision.
The approved release/tag flow includes automatic official MCP Registry publication for that exact
version. It does not authorize changing an existing Registry entry, republishing a historical
image, or adding another registry or signing mechanism.

## GitHub Actions And GHCR

[.github/workflows/release.yml](../.github/workflows/release.yml) builds and publishes the Docker
image to GHCR on pushes to `main`, semver tags matching `v*.*.*` and protected-main dispatches
for confirmed bot squashes or recovery. A dispatch accepts only a full mainline `revision`.
It cannot select the version-tag or MCP Registry jobs.
[Dependabot policy](../CONTRIBUTING.md#dependency-maintenance) ·
[Dispatch recovery and rollout evidence](dockerhub.md#recover-a-missing-main-dispatch)

Every image index produced by these triggers must have per-platform max-mode BuildKit SLSA
provenance and a native SPDX SBOM. These are native BuildKit attestation manifests, not a separate
GitHub artifact attestation or Cosign signature. Do not describe the images as separately signed.

Expected image tags:

- protected main pushes and dispatches use `sha-<full-main-sha>` and guarded promotion to `latest`.
  When a verified exact stable release owns that alias, the main build and retries use
  `main-sha-<full-main-sha>` instead.
- semver tag pushes publish `X.Y.Z`, `X.Y`, and `sha-<full-main-sha>`.

Image writers are serialized across main and release tags, with pending runs queued rather than
replacing each other using GitHub's documented
[`queue: max` concurrency setting](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency).
The current actionlint v1.7.12 schema does not yet recognize `queue`; when using that version,
lint the two writer workflows with `actionlint -ignore '^unexpected key "queue" for "concurrency" section' .github/workflows/{release,dockerhub}.yml`
and lint the other workflows normally. The workflow contract tests separately require the exact
queue configuration. Remove this narrow compatibility exception when actionlint supports it.

For main publication the workflow checks out the selected source separately from the trusted
workflow implementation. The image tag, revision labels, index annotations and smoke expectations
use that source even if the dispatch starts at a newer commit. The Docker job has `actions: read`
to verify the original run and its recorded digest before reuse. Only the live main tip may
advance GHCR `latest`. After anonymous verification the mirror uses the same writer group and
checks the original build identity and GHCR alias again before copying. A completed retry skips
the build, both writes and a redundant approval.

A stable release first anonymously checks the exact version and Registry
entry. An existing image must match the release version, source commit, ownership and runtime
configuration on both platforms, and pass the provenance/SBOM gate; it is reused, never rebuilt.
An existing Registry entry without its image is a hard failure, not permission to rebuild.

New release builds initially push only `X.Y.Z`. Before updating convenience aliases or publishing
Registry metadata, the workflow starts that digest-pinned image on the runner's native platform
with `--network=none` and a synthetic API key. It checks MCP initialization, the runtime version,
the complete tool catalog, and the actual stdio health-check command without calling API tools.
Both architectures still receive metadata and attestation verification; this runtime smoke test
does not claim to execute both architectures. Pull-request CI runs the same smoke test on a local
image without publishing it.

The workflow then copies the verified index, including attestations, to missing or older aliases
and reads them back. Immediately before planning writes, it reads remote annotated stable tags
and requires the current tag to still point to the verified release commit. If a newer release in
the same minor line exists, an older retry leaves `X.Y` alone even when that alias is missing or
stale; rerun the newer release to repair it. A newer `X.Y` image also stays untouched if its Git
tag is no longer visible. A SHA alias
from the same commit's main build can be promoted to the release digest; an unrelated or conflicting
release image stops recovery. Alias writes never rewrite the exact `X.Y.Z` image. The container
health check probes the configured HTTP host/port in HTTP mode; in stdio mode there is no HTTP
listener, and Docker tracks process liveness.

Watch the release workflow runs:

```bash
gh run list --repo enthouan/simplelogin-mcp --limit 10 \
  --json databaseId,name,headBranch,headSha,status,conclusion,event,createdAt,url
gh run view <run-id> --repo enthouan/simplelogin-mcp --json jobs --jq '.jobs[] | {name,status,conclusion,url}'
```

Verify the published images before announcing the release. The helper prints the immutable index
digest and both platform-manifest digests, checks the MCP ownership annotation, and fails when
either platform lacks provenance or an SPDX SBOM:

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

Run the check after the `docker` jobs on both `main` and the semver tag succeed. The
`latest` check covers the default-branch publication; `X.Y.Z` and `X.Y` cover the tag publication;
the shared `sha-<full-main-sha>` alias may point to the stable release. Check the separate
`main-sha-<full-main-sha>` tag when the main job reported that fallback. Record the
resolved index digest and the two platform digests in the release evidence.

BuildKit scans the final image stage for the native SBOM by default. Packages used only in earlier
builder stages are not included unless those stages explicitly opt in with
`BUILDKIT_SBOM_SCAN_STAGE`; do not treat the SBOM as a complete build-time dependency inventory.
Provenance and an SBOM provide evidence, not proof that an image is secure. A missing separate
GitHub/Cosign signature is not a release failure under the selected policy. Revisit keyless signing
only for the concrete triggers documented in the image trust policy, and obtain approval before
adding signing-related OIDC or attestation permissions. The separate Registry job's OIDC permission
authenticates metadata publication only; it does not sign images.

## Official MCP Registry Publication

The Registry job in [.github/workflows/release.yml](../.github/workflows/release.yml) depends on a
successful Docker job and runs only for stable `vX.Y.Z` tag pushes in
`enthouan/simplelogin-mcp`. It does not publish on `main`, pull requests, forks, prerelease tags, or
a manual dispatch. The tag, `package.json` version, `server.json` version, and OCI image identifier
must agree exactly; the workflow validates committed metadata instead of rewriting it at runtime.
The read-only release-policy job performs those checks before the Docker job can push an image.

Before publication, the job:

1. Installs a pinned, SHA-256-verified official `mcp-publisher` release.
2. Reads the exact Registry version. An existing active entry with identical `server.json`
   metadata still requires the image digest and trust checks before authentication and publication
   can be skipped. Conflicting
   metadata, an inactive entry, or an unsuccessful/ambiguous Registry read stops the job.
3. For an absent version, checks the semver image anonymously, ties its digest to the successful
   Docker job's built-or-reused output, verifies ownership, both platforms, source revision,
   runtime configuration, max provenance and SPDX SBOMs, and
   runs the official publisher's manifest validation before authenticating to the Registry.
4. If that exact version is absent, authenticates with `mcp-publisher login github-oidc` and makes
   one publication attempt, then reads the exact version back and verifies active status and
   identical metadata. Read-back checks retry only absence, network failures, HTTP 408/429 and
   server errors; authentication and malformed-response failures stop immediately. Publication
   must never retry blindly.
5. Removes temporary publisher credentials even when a step fails.

Only this job receives `contents: read` and `id-token: write`; it has no package-write or
attestation-write permission. GitHub's short-lived OIDC identity replaces a stored Registry secret,
PAT, or interactive device login, following the
[official GitHub Actions publishing guidance](https://modelcontextprotocol.io/registry/github-actions).

Record the exact-version Registry URL and immutable image digest with the release evidence. Check
the exact published version, not only `/versions/latest`: a delayed older release can be valid
without `isLatest: true`, because the Registry orders semantic versions. Registry metadata is
[immutable once published](https://modelcontextprotocol.io/registry/versioning), so a correction
requires a new approved version; do not try to overwrite an entry. Publication keeps the catalog
current but does not upgrade users' installed servers.

### Recovering A Failed Registry Job

If the Docker job succeeded but Registry publication failed, inspect the exact-version API entry
and the failed job's logs before retrying. A lost publisher response can still mean publication
succeeded. Prefer re-running **only the failed Registry job** after a transient failure; its
preflight treats an already active, identical entry as success without publishing again. For
future tags containing the image-reuse guard, re-running the Docker job or the whole workflow
verifies and reuses the exact image instead of rebuilding it, repeats the offline smoke test, and
repairs incomplete aliases without rolling a newer minor version backward. A failed image/trust
check stops recovery; it never authorizes replacement. Historical workflows without this guard
must not be re-run to repair Registry publication because they can overwrite released images.

Stop on metadata conflicts, inactive entries, changed image digests, or unresolved authentication
errors. Workflow or metadata corrections require the normal PR/release path; do not move the old
tag to pick up a fix. Any exceptional manual publication needs separate owner approval for its
exact payload and version. Leave the existing `1.0.2` image, tag, release, and Registry entry
unchanged; automation begins with a future approved release tag containing this workflow.

Keep the automation verification tracked in issue #102 until a genuine approved stable release
has successfully authenticated with GitHub OIDC, published its new Registry version and passed
the exact-version read-back. Local validation, green PR checks and an existing-entry no-op do not
prove that production write path. Record the tag run, version URL and image digest as evidence.

## Docker Hub publishing status

Only a successful main build can update `latest` on Docker Hub. Verify `dockerhub / latest` and
record both matching public digests and the source revision. The tag run's `dockerhub / preview`
and `dockerhub / publish` use the exact stable version. These jobs run independently of the
`registry` job. A Docker Hub failure can turn the overall run red. Once `release-policy`, `docker`
and `registry` succeed and their read-backs pass, continue the approved GitHub Release and
recover the Docker Hub copy independently.

The manual recovery workflow and historical backfill write exact versions. Preview on current
protected `main`. Both writers require a [reviewed recovery window](dockerhub.md#open-a-manual-recovery-window)
with `DOCKERHUB_ALLOW_MANUAL_RECOVERY=true` in the environment. Never rerun pre-guard writers.
Routine main and stable publications leave that variable unset. For the 13 originals
through v1.0.2, the backfill verifies pinned digests, original per-platform attestations and
HTTP health checks. New releases use the full release gate. [Docker Hub publishing runbook](dockerhub.md)

## GitHub Release

Create the GitHub Release after the tag policy and Docker jobs, GHCR image checks and exact-version
Registry verification pass. Use Bash in the repository root. Set `RELEASE_TAG` to the annotated
tag (for example, `vX.Y.Z`), and `RELEASE_COMMIT` and `RELEASE_IMAGE_DIGEST` to the source commit
and GHCR index digest printed by that tag's successful `registry` job.

Set `DOCKER_HUB_STATUS` to `available` after the mirror job succeeds, `pending` while a configured
copy is outstanding, or `disabled` if the tagged release has no Docker Hub destination. The current
[mirror](dockerhub.md) uses `docker.io/enthouan/simplelogin-mcp:X.Y.Z`. Generate the body first:

```bash
release_dir=$(mktemp -d)
(
  set -euo pipefail
  repo=enthouan/simplelogin-mcp
  tag=$RELEASE_TAG
  version=${tag#v}
  [[ $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $RELEASE_COMMIT =~ ^[0-9a-f]{40}$ ]] || exit 1
  [[ $RELEASE_IMAGE_DIGEST =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
  test "$(git rev-parse "refs/tags/${tag}^{commit}")" = "$RELEASE_COMMIT"
  test "$(gh api "repos/$repo/commits/$tag" --jq .sha)" = "$RELEASE_COMMIT"
  package_url=$(gh api --paginate "/users/enthouan/packages/container/simplelogin-mcp/versions?per_page=100" |
    jq -esr --arg v "$version" --arg d "$RELEASE_IMAGE_DIGEST" '
      [.[][] | select(.name == $d and (.metadata.container.tags | index($v))) | .html_url]
      | select(length == 1) | .[0] | select(type == "string" and length > 0)')

  notes=$release_dir/candidate.md
  git show "${RELEASE_COMMIT}:CHANGELOG.md" | awk -v tag="$tag" '
    /^## / { selected = ($0 == "## " tag); if (selected) count++; next }
    selected { print }
    END { if (count != 1) exit 1 }
  ' > "$notes"
  grep -q '[^[:space:]]' "$notes"

  hub_link=" · [Docker Hub](https://hub.docker.com/r/$repo)"
  hub_status=
  case $DOCKER_HUB_STATUS in
    available)
      curl -fsSL "https://hub.docker.com/v2/repositories/$repo/tags/$version" |
        jq -e --arg v "$version" --arg d "$RELEASE_IMAGE_DIGEST" \
          '.name == $v and .digest == $d' >/dev/null
      hub_status="Also available as \`docker.io/$repo:$version\`." ;;
    pending) hub_status="Docker Hub publication is pending." ;;
    disabled) hub_link= ;;
    *) echo 'Set DOCKER_HUB_STATUS to available, pending or disabled.' >&2; exit 1 ;;
  esac

  cat >> "$notes" <<EOF

### Installation

\`\`\`sh
docker pull ghcr.io/$repo:$version
\`\`\`

Supports \`linux/amd64\` and \`linux/arm64\`. [Docker Compose — Streamable HTTP](https://simplelogin-mcp.com/getting-started/docker/) · [Set up your MCP client](https://simplelogin-mcp.com/getting-started/clients/)$hub_link

To build from [tagged source](https://github.com/$repo/tree/$tag), follow [Local stdio](https://simplelogin-mcp.com/getting-started/stdio/#configure-a-client).
EOF
  if [ -n "$hub_status" ]; then printf '\n%s\n' "$hub_status" >> "$notes"; fi

  cat >> "$notes" <<EOF

### Verification

- Image digest — [\`$RELEASE_IMAGE_DIGEST\`]($package_url)
- Source tag — [$tag](https://github.com/$repo/tree/$tag)
- Source commit — [$RELEASE_COMMIT](https://github.com/$repo/commit/$RELEASE_COMMIT)

After connecting, discover the selected tools and verify a read-only call. [Verify through MCP](https://simplelogin-mcp.com/getting-started/docker/#verify-through-mcp)
EOF
  mv "$notes" "$release_dir/$tag-$RELEASE_COMMIT.md"
)
```

Review `$release_dir/$RELEASE_TAG-$RELEASE_COMMIT.md`. In the same shell, publish that file with zero uploaded assets.
GitHub supplies **Source code (zip)** and **Source code (tar.gz)**.

```bash
(
  set -euo pipefail
  notes="$release_dir/$RELEASE_TAG-$RELEASE_COMMIT.md"
  grep -q '[^[:space:]]' "$notes"
  test "$(gh api "repos/enthouan/simplelogin-mcp/commits/$RELEASE_TAG" --jq .sha)" = "$RELEASE_COMMIT"
  gh release create "$RELEASE_TAG" --repo enthouan/simplelogin-mcp --verify-tag \
    --title "$RELEASE_TAG" --notes-file "$notes"
)
```

Read back the body and asset count, then download and check both public source archives:

```bash
(
  set -euo pipefail
  gh api "repos/enthouan/simplelogin-mcp/releases/tags/$RELEASE_TAG" > "$release_dir/release.json"
  jq -e --arg tag "$RELEASE_TAG" --rawfile notes "$release_dir/$RELEASE_TAG-$RELEASE_COMMIT.md" '
    .name == $tag and .tag_name == $tag and .draft == false and .prerelease == false and .assets == [] and
    ((.body | rtrimstr("\n")) == ($notes | rtrimstr("\n")))
  ' "$release_dir/release.json"
  curl -fsSL "$(jq -er .zipball_url "$release_dir/release.json")" -o "$release_dir/source.zip"
  curl -fsSL "$(jq -er .tarball_url "$release_dir/release.json")" -o "$release_dir/source.tar.gz"
  unzip -tq "$release_dir/source.zip"
  tar -tzf "$release_dir/source.tar.gz" >/dev/null
)
```

Confirm each archive’s embedded commit (ZIP comment or tar PAX `comment`) equals `RELEASE_COMMIT`.
Extract each into a fresh directory and compare its `package.json` version with `${RELEASE_TAG#v}`.
Repeat the clean source build and initialize the downloaded server with the
[Local stdio](https://simplelogin-mcp.com/getting-started/stdio/#configure-a-client) client setup.
Record the reported version and read-only tool check with the release evidence.

## Milestone Closure

Close the milestone only after the release, primary publication jobs, GHCR images, and exact-version official
MCP Registry entry are verified:

```bash
gh api repos/enthouan/simplelogin-mcp/milestones --paginate \
  --jq '.[] | select(.title == "simplelogin-mcp X.Y")'
gh api -X PATCH repos/enthouan/simplelogin-mcp/milestones/<number> -f state=closed
```

Leave the milestone open if any required release artifact is missing or if follow-up release work is
still needed.
