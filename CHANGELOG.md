# Changelog

## Unreleased

## v1.2.0

**Upgrade note.** Before upgrading HTTP deployments, add each hostname or IP that clients or reverse proxies send in `Host` to `MCP_ALLOWED_HOSTS` unless it is a loopback address or the configured bind host. Use bare names or IPs without schemes or ports. For example, a Compose client using `http://simplelogin-mcp:3000/mcp` needs `MCP_ALLOWED_HOSTS=simplelogin-mcp`. A wildcard bind such as `0.0.0.0` does not allow arbitrary hosts. Keep bearer authentication and browser Origin settings separate. [HTTP access and exposure](https://simplelogin-mcp.com/reference/configuration/#http-access-and-exposure)

### Added

- Support the legacy 2025-11-25 and modern 2026-07-28 MCP protocol revisions over stdio and Streamable HTTP with TypeScript MCP SDK v2. ([Client compatibility](https://simplelogin-mcp.com/getting-started/compatibility/) · [#198](https://github.com/enthouan/simplelogin-mcp/pull/198))
- Keep `tools/list` discovery private to each server instance and give modern clients a zero-second cache lifetime. ([Client compatibility](https://simplelogin-mcp.com/getting-started/compatibility/) · [#198](https://github.com/enthouan/simplelogin-mcp/pull/198))
- Return schema-validated structured results for all 27 tools alongside their pretty-printed JSON text. ([Tool catalog](https://simplelogin-mcp.com/reference/tools/) · [#199](https://github.com/enthouan/simplelogin-mcp/pull/199))
- Add `pnpm smoke:compatibility` to verify legacy and modern protocol negotiation over stdio and authenticated HTTP, with `account_get_stats` as its only upstream read. ([Client compatibility](https://simplelogin-mcp.com/getting-started/compatibility/) · [#200](https://github.com/enthouan/simplelogin-mcp/pull/200))

### Changed

- Propagate MCP request cancellation through SimpleLogin requests and response reads, and report when an interrupted mutation may have completed upstream. ([Security & Data](https://simplelogin-mcp.com/guides/security/) · [#198](https://github.com/enthouan/simplelogin-mcp/pull/198))
- Update Hono to 4.13.28 and its Node.js adapter to 2.2.0. ([#196](https://github.com/enthouan/simplelogin-mcp/pull/196))
- Update development and website tooling, including Astro 7.5.6. ([#197](https://github.com/enthouan/simplelogin-mcp/pull/197))
- Update the SVG selector dependencies used to build the website. ([#194](https://github.com/enthouan/simplelogin-mcp/pull/194))

### Security

- Validate HTTP Host independently from browser Origin and allow explicit hostnames or IPs through `MCP_ALLOWED_HOSTS`. ([HTTP access and exposure](https://simplelogin-mcp.com/reference/configuration/#http-access-and-exposure) · [#198](https://github.com/enthouan/simplelogin-mcp/pull/198))
- Redact configured MCP bearer values when upstream API responses repeat them in errors or validated results. ([Security & Data](https://simplelogin-mcp.com/guides/security/) · [#200](https://github.com/enthouan/simplelogin-mcp/pull/200))
- Reject HTTP redirects in the smoke clients before forwarding credentials. ([Direct Node.js — Streamable HTTP](https://simplelogin-mcp.com/getting-started/http/#verify-through-mcp) · [#200](https://github.com/enthouan/simplelogin-mcp/pull/200))

## v1.1.0

**Upgrade note.** If another container reaches SimpleLogin MCP over the old default Compose
network, attach it to `simplelogin-mcp_network` (or your configured `SIMPLELOGIN_MCP_NETWORK`)
when you recreate the service. [Docker Compose controls](https://simplelogin-mcp.com/reference/configuration/#docker-compose-controls)

### Added

- Launch the server from a Git tag or commit with npm 11. For example, run
  `npx github:enthouan/simplelogin-mcp#v1.1.0` to build this release on first use.
  ([Local stdio](https://github.com/enthouan/simplelogin-mcp#local-stdio) · [#183](https://github.com/enthouan/simplelogin-mcp/pull/183))
- Stable releases can be mirrored to `docker.io/enthouan/simplelogin-mcp`, preserving the GHCR
  digest for the multi-platform image. ([Docker Compose — Streamable HTTP](https://simplelogin-mcp.com/getting-started/docker/) · [#160](https://github.com/enthouan/simplelogin-mcp/pull/160), [#162](https://github.com/enthouan/simplelogin-mcp/pull/162))
- Control which tools clients can discover and call with `SIMPLELOGIN_ENABLED_TOOLS` and
  `SIMPLELOGIN_DISABLED_TOOLS`. The default catalog exposes all 27 tools, and the SimpleLogin API
  key keeps its existing permissions. ([Tool selection](https://simplelogin-mcp.com/reference/configuration/#tool-selection) · [#170](https://github.com/enthouan/simplelogin-mcp/pull/170))
- Valid selections can expose zero tools. Clients can still initialize and discover an empty
  catalog over stdio and HTTP. ([Tool selection](https://simplelogin-mcp.com/reference/configuration/#tool-selection) · [#173](https://github.com/enthouan/simplelogin-mcp/pull/173))
- Successful startup writes a JSON `server_ready` event to stderr with the version, transport,
  tool count, and tool names. An empty catalog logs at warning level.
  ([Startup events](https://simplelogin-mcp.com/guides/operations/#startup-events) · [#174](https://github.com/enthouan/simplelogin-mcp/pull/174))
- Invalid configuration writes a JSON `configuration_error` event with safe diagnostics to stderr
  before the transport starts. Other log messages keep their existing text format.
  ([Startup events](https://simplelogin-mcp.com/guides/operations/#startup-events) · [#174](https://github.com/enthouan/simplelogin-mcp/pull/174))

### Changed

- Share a filtered tool search by copying its URL. Each tool lists its inputs, constraints,
  expected results and the effects of repeating a call. ([Tool catalog](https://simplelogin-mcp.com/reference/tools/) · [#185](https://github.com/enthouan/simplelogin-mcp/pull/185))
- Choose a client based on its transport support and setup requirements. The guide explains
  limitations for stdio and HTTP connections. ([Client compatibility](https://simplelogin-mcp.com/getting-started/compatibility/) · [#185](https://github.com/enthouan/simplelogin-mcp/pull/185))
- Docker Hub’s `latest` tracks protected `main` and matches GHCR after the mirror completes.
  Pin an exact version tag for a stable deployment. ([Docker Compose — Streamable HTTP](https://simplelogin-mcp.com/getting-started/docker/) · [#180](https://github.com/enthouan/simplelogin-mcp/pull/180), [#182](https://github.com/enthouan/simplelogin-mcp/pull/182))
- Clarify which tools to use for alias, domain, and contact workflows, how to reuse returned IDs,
  and how account-info calls report API-key errors. ([Tool catalog](https://simplelogin-mcp.com/reference/tools/) · [#177](https://github.com/enthouan/simplelogin-mcp/pull/177))
- Give startup `configuration_error` issues stable reason codes and use an optional `message`
  field for operator guidance. ([Startup events](https://simplelogin-mcp.com/guides/operations/#startup-events) · [#179](https://github.com/enthouan/simplelogin-mcp/pull/179))
- Both Compose files use a named bridge network. Set `SIMPLELOGIN_MCP_NETWORK` to choose its name.
  ([Docker Compose controls](https://simplelogin-mcp.com/reference/configuration/#docker-compose-controls) · [#168](https://github.com/enthouan/simplelogin-mcp/pull/168))
- Update Hono to 4.13.27 and its Node.js adapter to 2.1.12.
  ([#166](https://github.com/enthouan/simplelogin-mcp/pull/166), [#188](https://github.com/enthouan/simplelogin-mcp/pull/188))
- Update development and website dependencies, including ESLint 10.17.0, Vitest 5.1.2,
  and Astro 7.5.1. ([#167](https://github.com/enthouan/simplelogin-mcp/pull/167), [#189](https://github.com/enthouan/simplelogin-mcp/pull/189))

### Fixed

- New iPhone Home Screen shortcuts use the round SimpleLogin MCP logo.
  ([#187](https://github.com/enthouan/simplelogin-mcp/pull/187))
- Calls to hidden or unknown tool names now return the same JSON-RPC error on both transports
  (`-32602`, `Tool not found`). ([Tool selection](https://simplelogin-mcp.com/reference/configuration/#tool-selection) · [#173](https://github.com/enthouan/simplelogin-mcp/pull/173))
- Update the `cross-spawn` dependency used by the MCP SDK and test tooling to 7.1.2, which fixes
  a Windows command-injection vulnerability. ([GitHub advisory](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) · [#175](https://github.com/enthouan/simplelogin-mcp/pull/175))

## v1.0.5

### Changed

- Refresh production dependencies: MCP SDK 1.32.2, Hono 4.13.18, and its Node.js server
  adapter 2.1.8.
- Refresh development and website dependencies, including Vitest 5.1.0, Astro 7.4.12,
  and Prettier 3.10.1.
- Update the pinned pnpm setup and Docker login GitHub Actions.

### Fixed

- Keep Astro website checking on a compatible stable WebAssembly runtime and preserve
  the Starlight search button's accessible name.
- Include workspace patches in Docker dependency-install stages so frozen installs work
  with patched website dependencies.

## v1.0.4

### Changed

- Refresh production dependencies: MCP SDK 1.32.1, Hono 4.13.13, its Node.js server adapter
  2.1.5, and Zod 4.6.7.
- Refresh development and website dependencies, including Vitest 5.0.1 and
  prettier-plugin-astro 1.0.1 with its updated Astro formatting.
- Update the pinned setup-node and upload-artifact GitHub Actions.

## v1.0.3

### Changed

- Validate stable release metadata and annotated main-branch tags before publishing images, reuse
  verified exact images on retries, and reserve minor aliases for newer remote release tags even
  when those aliases are missing or stale.
- Gate official MCP Registry publishing on offline image startup, complete tool discovery, source
  identity, and the existing per-platform provenance and SBOM checks.

### Fixed

- Make container health checks transport-aware and respect configured HTTP bind addresses and ports.
- Stop Registry read-back retries on permanent authentication or malformed-response failures.

## v1.0.2

### Changed

- Refresh production dependencies, including the MCP SDK, Hono, its Node.js server adapter, and Zod.
- Refresh development, website, and pinned GitHub Actions dependencies.
- Clarify README workflows and setup instructions, and schedule grouped Dependabot updates twice
  monthly.

## v1.0.1

### Changed

- Publish future GHCR images with explicit max-mode BuildKit SLSA provenance and native SPDX SBOM
  attestations, while deferring separate image signing.
- Refresh production, development, website, and pinned GitHub Actions dependencies.

### Fixed

- Update the transitive `fast-uri` and `qs` runtime dependencies to versions that address
  published host-confusion, SSRF, and denial-of-service advisories.
- Correct the official MCP Registry OCI package metadata so the version is carried only by the
  immutable image identifier accepted by the Registry publisher.
- Finalize the staged Docker MCP Registry metadata with its validated catalog title, formatting,
  and exact v1.0.0 source pin.

## v1.0.0

### Added

- Display the public GitHub repository's star count in the website's desktop and mobile navigation,
  using one bounded build-time request with an accessible count-free fallback when GitHub is
  unavailable.

### Fixed

- Harden GitHub Actions pinning tests against malformed slash-separated action references and
  replace the CodeQL-flagged generic HTML tag matcher in website contracts with a direct rendered
  disclaimer assertion.

## v0.9.0

### Added

- Add an Astro Starlight project website with transport setup guides, prominent security guidance,
  accessible install controls, and tool coverage generated from the canonical catalog.
- Strengthen release-candidate validation with package, Compose, local-image, MCP Registry,
  compiled-startup, and redacted full-history secret checks.

### Changed

- Make Docker Compose pass only documented runtime settings into published and local-build
  containers while preserving proxy and private-CA configuration.
- Split website contract and browser validation into focused suites covering content, generated
  output, publication safeguards, accessibility, navigation, and responsive behavior.
- Pin third-party GitHub Actions to immutable commit SHAs and enforce the policy with an automated
  workflow check.
- Freeze the reviewed 27-tool MCP protocol contract in release validation, including tool order,
  descriptions, schemas, annotations, and literal confirmation for permanent deletions.
- Make live-smoke recovery safer by reserving a private recovery record before mutation, retaining
  unverified create ids only for manual inspection, and requiring ownership evidence before
  automatic cleanup.
- Refresh the MCP SDK and Hono runtime stack, supported development dependencies, and GitHub Actions
  tooling.

## v0.8.1

### Changed

- Refresh production and development dependencies, including Hono, the MCP SDK, ESLint, Prettier,
  TypeScript, Vitest, and their supporting packages.
- Refresh the Docker and GitHub Actions toolchain, including the pnpm setup, build, metadata, and
  Buildx actions.

## v0.8.0

### Added

- Add a Dependabot auto-merge workflow for same-repository npm/pnpm, GitHub Actions, and Docker
  patch/minor updates, while keeping major updates and Docker runtime baseline jumps manual.
- Add weekly, grouped Dependabot version checks for npm/pnpm dependencies, GitHub Actions, and
  Docker image references, and gate PRs with a non-publishing Docker/release dry run.
- Add MCP Registry readiness documentation, Docker MCP Registry staging metadata, and drift checks
  for the existing GHCR distribution path.

### Changed

- Split Docker Compose workflows so `docker-compose.yml` runs the published GHCR image by default,
  `docker-compose.local.yml` builds from the checkout as `simplelogin-mcp:local`, and the Docker
  docs distinguish operator deployments from local image validation.
- Refresh the runtime baseline to Node.js 24 and `node:24-bookworm-slim`, align CI, engines, types,
  and docs with that floor, and switch Docker healthchecks to Node's built-in `fetch`.

## v0.7.0

### Added

- Add public-ready repository documentation: expanded install, configuration, client setup,
  self-hosted SimpleLogin, and troubleshooting guidance in the README, plus contributing, support,
  and release-process docs.
- Add public API coverage and non-goals documentation for supported, deferred, and intentionally
  excluded SimpleLogin API areas.

## v0.6.0

### Added

- Add an opt-in live SimpleLogin smoke-test workflow through `pnpm smoke:live`, with stdio and HTTP
  runbook coverage in `docs/live-smoke-test.md` and offline smoke-runner tests for cleanup,
  failure summaries, HTTP auth, and startup behavior.

### Changed

- Standardize the public MCP tool surface for the 0.6 milestone: tool names are documented as
  stable 1.0 candidates, every registered tool now carries complete MCP behavior annotations, and
  the generated tool catalog documents each tool's bounds and output shape. Mail-routing updates
  that can stop future delivery, including alias mailbox reassignments and custom-domain routing
  changes, are marked destructive.
- Bound `custom_domain_trash_list` responses with local `page_id`/`limit` pagination (default page
  0, default limit 100, max 500) and return `{ aliases, page_id, limit, returned, total, more }` so
  the unpaginated SimpleLogin endpoint cannot produce unbounded MCP responses while still allowing
  older trash entries to be reached.
- Improve runtime failure diagnostics: SimpleLogin API JSON, text, empty, malformed, timeout,
  abort, network, and rate-limit failures now map deterministically to typed MCP errors with status
  and endpoint context. Logs stay on stderr with redacted structured metadata and never include API
  keys, MCP auth tokens, authorization headers, or request bodies.
- Keep 429 handling explicit and non-retrying in 0.6: rate-limit responses surface the status,
  endpoint, server message, and `Retry-After` hint when present, leaving retry policy to the caller
  so mutating tools are not repeated implicitly.

## v0.5.0

### Added

- Add custom-domain tools: `custom_domain_list` to inspect each domain's verification status,
  settings, and mailboxes, `custom_domain_update` to change the supported settings (catch-all,
  random prefix generation, display name, and the domain's mailbox set), and
  `custom_domain_trash_list` to audit a domain's deleted aliases. Domain create/delete and DNS
  verification are not exposed by the SimpleLogin API and stay in the web UI; they are documented
  as non-goals.
- Guard `custom_domain_update` with local pre-flight checks that reject bad requests with a clear
  message before SimpleLogin is contacted (the API answers them with a generic 400): empty change
  sets, an empty `mailbox_ids` set (a domain must keep at least one mailbox), and more than 20
  mailboxes (the SimpleLogin per-domain cap).
- Add account utility tools: `account_get_stats` for the lifetime alias/forward/reply/block
  counters, `notification_list` and `notification_mark_read` for account notifications, and
  `settings_get`/`settings_update` for the account-wide alias settings. `settings_update` is
  conservative by design: it covers only the five documented alias-behavior fields
  (`alias_generator`, `notification`, `random_alias_default_domain`, `sender_format`,
  `random_alias_suffix`), validates the enum fields locally, and rejects no-op calls before
  SimpleLogin is contacted (the API silently accepts an empty PATCH). Auth, payment,
  account-deletion, and sudo-style endpoints stay out of scope.

## v0.4.0

### Added

- Add mailbox management tools: `mailbox_create` to add a mailbox (verification email sent; the
  mailbox is unusable until verified), `mailbox_update` to promote a verified mailbox to account
  default, change its address (pending until the new address is verified), or cancel a pending
  address change, and `mailbox_delete` to remove a mailbox.
- Guard mailbox mutations with local pre-flight checks that reject bad requests before SimpleLogin
  is contacted: `mailbox_delete` requires `confirm: true` plus an explicit alias fate (exactly one
  of `transfer_aliases_to` or `delete_aliases: true`), refuses to delete the default mailbox, and
  validates the mailbox and transfer target against the live mailbox list (target must exist, be
  verified, and differ from the mailbox being deleted); `mailbox_update` rejects empty change sets,
  `set_default`/`cancel_email_change` values other than `true` (SimpleLogin silently ignores
  `false`), and combining an address change with its cancellation.
- Document mailbox verification, default-mailbox, and alias ownership/transfer behavior in the
  README.

## v0.3.0

### Added

- Add `alias_activity_list`, a read-only tool that returns an alias's forward/reply/block activity
  history. Results are paginated at 20 entries per page (`page_id`, zero-based) so responses stay
  bounded, making it suitable for auditing how a specific alias has been used.
- Add alias contact (reverse-alias) tools: `contact_list` (read-only, paginated at 20 per page),
  `contact_create` to make a reverse alias for sending mail from an alias, `contact_set_blocked` to
  block or unblock forwarding from a contact, and `contact_delete` to remove one. `contact_set_blocked`
  is idempotent (it reads the contact's current state first, so setting a state it is already in is a
  no-op), and `contact_delete` requires `confirm: true` to guard the permanent, irreversible removal.

## v0.2.0

### Security

- **Breaking:** The HTTP server now binds `127.0.0.1` by default (was `0.0.0.0`), so a fresh
  deployment is reachable only from the local machine. Set the new `HOST` variable to expose it.
- Refuse to start when bound to a non-loopback address without `MCP_AUTH_TOKEN`, preventing
  accidental unauthenticated exposure of full SimpleLogin account control. Override with
  `ALLOW_UNAUTHENTICATED_EXPOSURE=true` only when exposure is contained elsewhere.
- Validate the `Origin` header on `POST /mcp` (DNS-rebinding / CSRF defense); loopback origins are
  allowed by default and extra origins can be added via `MCP_ALLOWED_ORIGINS`.
- Publish the Docker Compose port on the host's loopback only (`127.0.0.1:3000:3000`) while keeping
  the non-loopback auth guard active, so Compose deployments require `MCP_AUTH_TOKEN`.
- Add `SECURITY.md` documenting the credential risk model, network exposure model, and vulnerability
  reporting.

### Changed

- **Breaking:** Replace the stateless `alias_toggle` tool with `alias_set_enabled`, which takes an
  explicit `enabled` boolean. Setting an alias to a state it is already in is a no-op, so agents can
  set enabled state predictably without first reading the alias.
- **Breaking:** `alias_delete` now requires `confirm: true` to guard against accidental permanent
  deletion.

### Fixed

- Reject no-op `alias_update` calls (no fields to change) before contacting SimpleLogin.
- Reject `alias_update` calls that pass both `mailbox_id` and `mailbox_ids`, which are mutually
  exclusive.
- Treat blank optional env-file values as unset, so copied `.env.example` files can leave optional
  settings empty.

## v0.1.0

Initial private MVP release for a self-hostable SimpleLogin MCP server.

### SimpleLogin Tools

- Add alias listing with pagination, enabled/disabled/pinned filters, and free-text search.
- Add alias lookup by numeric id.
- Add random alias creation with optional `uuid` or `word` mode, note, and hostname context.
- Add custom alias creation from a prefix, signed suffix, mailbox ids, and optional note/name/hostname.
- Add alias updates for note, name, mailbox ownership, PGP disabled state, and pinned state.
- Add alias delete and enable/disable toggle tools.
- Add alias creation options lookup for `can_create`, suffixes, signed suffixes, and prefix suggestions.
- Add alias-domain listing for domains available during alias creation.
- Add mailbox listing for mailbox ids used by alias create/update workflows.
- Add account info lookup for API-key sanity checks.

### Runtime And Configuration

- Support Streamable HTTP transport for self-hosted/container deployments.
- Support stdio transport for local MCP clients.
- Expose `GET /health` for basic HTTP health checks.
- Validate environment configuration with Zod.
- Support `SL_API_KEY`, `TRANSPORT`, `PORT`, `SL_API_URL`, `MCP_AUTH_TOKEN`, and `SL_REQUEST_TIMEOUT_MS`.
- Centralize SimpleLogin API requests in a typed client with response validation and timeout handling.

### Deployment And Documentation

- Add Dockerfile and Docker Compose configuration.
- Add `.env.example` documenting supported configuration.
- Add README quick start, SimpleLogin API key setup, HTTP client setup, stdio client setup, and self-hosted SimpleLogin notes.
- Add release workflow for publishing a multi-arch GHCR image.
