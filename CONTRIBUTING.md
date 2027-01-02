# Contributing

Thanks for helping improve `simplelogin-mcp`. This project is pre-1.0, but the public MCP tool
surface is treated carefully: tool names, bounds, annotations, and safety behavior should not drift
without explicit documentation and tests.

For a user-visible change, add a short entry to `## Unreleased` in [the changelog](CHANGELOG.md)
and link the contributing PR once it has a number. The [release guide](docs/release-process.md#prepare-the-release-pull-request)
explains how entries become published release notes.

## Requirements

- Git.
- Node.js 24.x.
- pnpm, preferably through Corepack (`corepack enable`).
- Docker and Docker Compose when changing container behavior.
- A SimpleLogin API key only when intentionally running the manual live smoke test.

Do not use live SimpleLogin credentials in unit tests, fixtures, logs, screenshots, or pull request
text. `.env` is for local Compose use and must stay untracked.

## Setup

```bash
git clone https://github.com/enthouan/simplelogin-mcp.git
cd simplelogin-mcp
corepack enable
pnpm install --frozen-lockfile
pnpm exec playwright install chromium webkit
```

Local `pnpm` commands do not automatically load `.env`. Export environment variables in your shell
or source `.env` before running the server locally.

## Development Commands

```bash
pnpm typecheck      # TypeScript without emit
pnpm lint           # ESLint
pnpm build          # compile TypeScript to dist/
pnpm test           # Vitest unit tests, no live network required
pnpm website:check  # Astro diagnostics, one build, then static and browser checks
pnpm format         # Prettier write
pnpm format:check   # Prettier check
pnpm smoke:live     # manual live SimpleLogin smoke test; opt-in only
```

Run the full validation set before opening a pull request:

```bash
pnpm typecheck
pnpm lint
pnpm build
pnpm test
pnpm website:check
pnpm format:check
```

When changing Docker behavior, validate both Compose paths. The default `docker-compose.yml` is the
published-image operator path; use `docker-compose.local.yml` for source changes and image
validation:

```bash
SL_API_KEY=compose-validation docker compose --env-file .env.example config --no-env-resolution --quiet
SL_API_KEY=compose-validation docker compose --env-file .env.example -f docker-compose.local.yml config --no-env-resolution --quiet
SL_API_KEY=compose-validation docker compose --env-file .env.example -f docker-compose.local.yml build
```

Live smoke tests are not part of normal CI. Use them only when a change needs live SimpleLogin
verification, and follow [docs/live-smoke-test.md](docs/live-smoke-test.md).

## Dependency Maintenance

Dependabot checks npm/pnpm dependencies, GitHub Actions, and Docker image references twice monthly,
on the 1st and 15th at 08:30, 09:00, and 09:30 respectively, in the America/Los_Angeles timezone.
Security updates run independently of this version-update schedule. CI remains the gate for every
generated dependency pull request, including a non-publishing Docker/release dry run for PRs.

The read-only `Dependabot Policy` workflow runs on `pull_request` for same-repository,
non-draft PRs authored and triggered by `dependabot[bot]` against `main`. It uses the pinned
metadata action with commit verification enabled. The successful eligibility step belongs to
the exact PR number and head SHA. Every update in a group must be a verified
`version-update:semver-patch` or `version-update:semver-minor` for npm/pnpm
(`npm` or `npm_and_yarn`), GitHub Actions (`github-actions` or `github_actions`), or Docker
(`docker`). Major updates, unknown classifications, unsupported ecosystems and extra commits
require manual review.

For `dependabot/**` branches, either policy or PR CI completion triggers `Dependabot Auto-Merge`
from protected `main`. A PR can change its own workflow. Before trusting the eligibility step,
the merge job compares the policy workflow's Git blob at the exact PR head with the one on
current protected `main`. Changes to the policy workflow require manual review. The merge job
reads the current PR and both workflow results directly from GitHub without running PR code
or consuming artifacts. It matches the triggering workflow by path, workflow ID, run ID and
attempt. Both `check` and `docker` must succeed on the current head in the latest complete CI
attempt. The single signed bot commit must be based on the current main tip. All review
conversations must be resolved and GitHub must permit the normal squash with that exact
head. A stale, partial or blocked result leaves the PR open. After
resolving a blocker, rerun all CI jobs on the same eligible head or have Dependabot rebase
a stale branch so the checks run again.

The confirmed squash triggers [main image publication](docs/dockerhub.md#recover-a-missing-main-dispatch).
Human merges retain normal push publication.

## Adding Or Changing API Coverage

Keep endpoint changes small and traceable:

1. Add or update the API path in [src/constants.ts](src/constants.ts).
2. Add or update Zod request/response schemas in [src/schemas/](src/schemas).
3. Add a thin method in [src/client/simplelogin.ts](src/client/simplelogin.ts). The shared
   `request()` helper owns authentication, timeouts, error parsing, redaction, and response
   validation.
4. Register the MCP tool in [src/tools/](src/tools) with clear input descriptions and annotations
   from [src/tools/catalog.ts](src/tools/catalog.ts), plus an explicit output schema for its
   normalized public success result.
5. Add focused unit tests for client behavior, tool registration, local guardrails, and error
   handling. Tests must use stubs and fixtures, not live credentials.
6. Update public docs: [README.md](README.md), [TOOL_CATALOG.md](TOOL_CATALOG.md), and
   [docs/api-coverage.md](docs/api-coverage.md) when scope changes.

Prefer read-only or locally guarded behavior first. Permanent deletes require explicit
confirmation inputs, and mail-routing changes that can stop future delivery must be documented as
destructive.

## Tool Catalog And Documentation Drift

[src/tools/catalog.ts](src/tools/catalog.ts) is the source for registered tool order, annotation
expectations, bounds, and generated catalog text. [TOOL_CATALOG.md](TOOL_CATALOG.md) is the public
rendering of that source, and [test/tools.test.ts](test/tools.test.ts) checks that:

- registered tool names exactly match the catalog order;
- the protocol-boundary digest freezes titles, descriptions, annotations, and input/output schemas;
- tool annotations match the catalog;
- permanent-delete tools require literal `confirm: true` over MCP;
- bounded reads document `page_id`, limits, and defaults;
- the concise README points readers to the generated catalog instead of duplicating it;
- `TOOL_CATALOG.md` matches the formatted output of `renderToolCatalogMarkdown()`.

When a tool changes, update the catalog source and the public docs together, regenerate
`TOOL_CATALOG.md`, and confirm `pnpm test` still passes.

Successful tools validate one public value against `outputSchema` and use that value for both
`structuredContent` and the existing pretty-printed JSON text. Test the advertised JSON Schema
against actual results. Keep safe errors under `isError: true` without structured success data.
Only `alias_domains_list` returns an array. Modern clients receive it directly. Legacy clients
receive `{ result: [...] }` in `structuredContent`, while the JSON text stays an array. A top-level
primitive would use the same wrapper, including `false`, `0`, `""` and `null`. No current tool
returns a primitive.

## Branch And Pull Request Hygiene

- Branch from current `origin/main`.
- Keep each pull request scoped to one issue or one coherent change.
- Do not rename existing MCP tools or change runtime behavior in documentation-only issues.
- Include validation commands and results in the pull request description.
- Do not include secrets, machine-local tokens, or private account details.
- Use short, direct commit and pull request titles that match the repository history.
- The `main` branch is protected; release and feature work should go through pull requests.

Security issues should not be filed publicly. Follow [SECURITY.md](SECURITY.md).
