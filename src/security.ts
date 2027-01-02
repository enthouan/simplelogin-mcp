import { isIP } from 'node:net';

/**
 * @module security
 * Pure, side-effect-free predicates that decide whether an HTTP bind address or a
 * request Origin is safe. Kept apart from config/transport wiring so the security
 * decisions are trivially unit-testable in isolation.
 */

/**
 * Is `host` a loopback bind address, reachable only from the local machine?
 * Covers `localhost`, the entire `127.0.0.0/8` block, and IPv6 `::1` (with or
 * without brackets). Wildcards (`0.0.0.0`, `::`) are NOT loopback: they bind every
 * interface and therefore expose the server to the LAN / internet.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (h === 'localhost' || h === '::1') return true;
  return isIP(h) === 4 && Number(h.split('.')[0]) === 127;
}

/** Normalize an allowlisted host name or IP literal, or reject malformed input. */
export function normalizeHostName(hostname: string): string | undefined {
  if (hostname.length === 0 || hostname.trim() !== hostname) return undefined;
  let host = hostname;
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!host.startsWith('[') || !host.endsWith(']')) return undefined;
    host = host.slice(1, -1);
    if (isIP(host) !== 6) return undefined;
  }
  if (host.length === 0 || host.includes('%')) return undefined;
  if (isIP(host) === 6) {
    const canonical = new URL(`http://[${host}]`).hostname.slice(1, -1).toLowerCase();
    return canonical === '::' ? undefined : canonical;
  }
  if (host.includes(':') || /[^A-Za-z0-9.-]/.test(host)) return undefined;

  const normalized = host.toLowerCase().replace(/\.$/, '');
  if (normalized.length === 0 || normalized.length > 253) return undefined;
  if (normalized === '0.0.0.0') return undefined;
  if (isIP(normalized) === 4) return normalized;
  if (/^[0-9.]+$/.test(normalized)) return undefined;
  const labels = normalized.split('.');
  if (
    labels.some(
      (label) =>
        label.length === 0 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    return undefined;
  }
  return normalized;
}

/** Parse a Host authority and reject malformed ports or unbracketed IPv6. */
export function parseHostAuthority(authority: string | undefined): string | undefined {
  if (!authority?.trim() || authority.trim() !== authority || /[\s,/?#@\\]/.test(authority)) {
    return undefined;
  }

  let hostname: string;
  let port: string | undefined;
  if (authority.startsWith('[')) {
    const match = /^(\[[^\]]+\])(?::(\d+))?$/.exec(authority);
    if (!match) return undefined;
    hostname = match[1]!;
    port = match[2];
    if (isIP(hostname.slice(1, -1)) !== 6) return undefined;
  } else {
    const match = /^([^:]+)(?::(\d+))?$/.exec(authority);
    if (!match) return undefined;
    hostname = match[1]!;
    port = match[2];
    if (hostname.includes(':')) return undefined;
  }

  if (port !== undefined) {
    const portNumber = Number(port);
    if (!Number.isSafeInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      return undefined;
    }
  }
  return normalizeHostName(hostname);
}

/** Is a Host header allowed for this listener and explicit hostname allowlist? */
export function isAllowedHost(
  header: string | undefined,
  bindHost: string,
  allowedHosts: readonly string[],
): boolean {
  const requested = parseHostAuthority(header);
  if (!requested) return false;
  const configuredBindHost = normalizeHostName(bindHost);
  const authorityHost = header!.startsWith('[')
    ? header!.slice(1, header!.indexOf(']'))
    : header!.replace(/:\d+$/, '');
  if (authorityHost.endsWith('.') && isLoopbackHost(requested)) {
    return requested === configuredBindHost || allowedHosts.includes(requested);
  }
  if (isLoopbackHost(requested)) return true;
  return requested === configuredBindHost || allowedHosts.includes(requested);
}

/**
 * Is `origin` allowed to drive `POST /mcp`? Used to defend a loopback-bound server
 * against DNS-rebinding / CSRF from a malicious web page: a browser always sends an
 * `Origin` header, and an attacker page's origin (e.g. `https://evil.com`) will not
 * match. Loopback origins are trusted by default so local tooling (the MCP Inspector,
 * a localhost web client on another port) keeps working; operators can allow extra
 * origins via `MCP_ALLOWED_ORIGINS`. Non-browser MCP clients send no Origin at all;
 * those are handled by the caller, which only consults this for a present Origin.
 */
export function isAllowedOrigin(origin: string, allowedOrigins: string[]): boolean {
  if (!origin) return false;
  const schemeEnd = origin.indexOf('://');
  if (schemeEnd < 1 || !/^[A-Za-z][A-Za-z0-9+.-]*$/.test(origin.slice(0, schemeEnd))) return false;
  const authority = origin.slice(schemeEnd + 3);
  if (/[/?#\\]/.test(authority) || !parseHostAuthority(authority)) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  if (allowedOrigins.includes(origin)) return true;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const rawHostname = authority.startsWith('[')
    ? authority.slice(1, authority.indexOf(']'))
    : authority.replace(/:\d+$/, '');
  if (rawHostname.endsWith('.')) return false;
  return isLoopbackHost(parseHostAuthority(authority) ?? '');
}
