# ![SimpleLogin MCP](https://simplelogin-mcp.com/simplelogin-mcp-wordmark.svg)

A self-hostable Model Context Protocol server for managing SimpleLogin aliases, contacts,
mailboxes, custom domains and account settings. Connect an MCP client over stdio or Streamable HTTP.
[Source repository](https://github.com/enthouan/simplelogin-mcp) · [Setup and client guides](https://simplelogin-mcp.com/getting-started/)

Docker Hub carries builds for **linux/amd64** and **linux/arm64**. Both registries publish
`latest` from the main branch. After the mirror succeeds, `latest` resolves to the same image on
Docker Hub and GHCR. Each exact version available in both registries has the same digest.
Pin an exact release for a repeatable deployment. [GHCR package](https://github.com/enthouan/simplelogin-mcp/pkgs/container/simplelogin-mcp)

Each copy preserves the GHCR index digest, both platform images and their original BuildKit
attestations. Releases through `1.0.0` carry provenance and have no SPDX SBOM. Starting with
`1.0.1`, both platforms carry max-mode SLSA provenance and an SPDX SBOM. Through `1.0.2`,
the built-in container health check requires HTTP mode. Starting with `1.0.3`, it also supports
stdio. [Verification guide](https://github.com/enthouan/simplelogin-mcp/blob/main/docs/dockerhub.md)
