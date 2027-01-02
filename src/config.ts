/**
 * @module config
 * Environment parsing and validation via Zod. Fails fast with a readable message
 * listing every offending variable so misconfiguration is obvious at startup.
 */
import { z } from 'zod';
import { isIP } from 'node:net';
import { isLoopbackHost, normalizeHostName } from './security.js';
import { TOOL_NAMES, type ToolName } from './tools/catalog.js';

const CONFIG_HINTS: Partial<Record<ConfigurationSetting, string>> = {
  TRANSPORT: 'set TRANSPORT to "stdio" for local MCP clients or "http" for the HTTP server.',
  HOST: 'set HOST to a hostname or IP address. For IPv6 loopback, use HOST=::1.',
  MCP_ALLOWED_HOSTS:
    'set MCP_ALLOWED_HOSTS to comma-separated bare hostnames or IPs. Do not include schemes or ports.',
  PORT: 'set PORT to an integer from 1 to 65535.',
  SL_API_URL: 'set SL_API_URL to an absolute http(s) URL such as https://app.simplelogin.io.',
  SL_API_KEY: 'set SL_API_KEY to a non-empty SimpleLogin API key.',
  ALLOW_UNAUTHENTICATED_EXPOSURE: 'set ALLOW_UNAUTHENTICATED_EXPOSURE to true, false, 1, or 0.',
  SL_REQUEST_TIMEOUT_MS: 'set SL_REQUEST_TIMEOUT_MS to an integer from 1 to 2147483647.',
};

/** Parse an env flag forgivingly: `true`/`1` → true, `false`/`0` → false (default). */
const boolEnv = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
  z.enum(['true', 'false', '1', '0']).default('false'),
);

const optionalEnvString = z.preprocess(
  (v) => (typeof v === 'string' && v.trim().length === 0 ? undefined : v),
  z.string().min(1).optional(),
);

const ConfigSchema = z.object({
  TRANSPORT: z.enum(['stdio', 'http']).default('http'),
  // Default to loopback so a fresh HTTP deployment is reachable only from the local
  // machine. Binding a public/LAN interface (0.0.0.0, a specific IP) is an explicit,
  // deliberate change. See the exposure guard below.
  HOST: z
    .string()
    .min(1)
    .refine(isValidHostSetting)
    .transform(normalizeBindHost)
    .default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  SL_API_URL: z
    .string()
    .url()
    .refine((value) => isHttpUrl(value))
    .default('https://app.simplelogin.io'),
  SL_API_KEY: z.string().min(1, 'SL_API_KEY is required'),
  MCP_AUTH_TOKEN: optionalEnvString,
  MCP_ALLOWED_ORIGINS: optionalEnvString,
  MCP_ALLOWED_HOSTS: optionalEnvString,
  SIMPLELOGIN_ENABLED_TOOLS: z.string().optional(),
  SIMPLELOGIN_DISABLED_TOOLS: z.string().optional(),
  ALLOW_UNAUTHENTICATED_EXPOSURE: boolEnv,
  SL_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1).max(2_147_483_647).default(15000),
});

type ConfigurationSetting = keyof z.infer<typeof ConfigSchema>;
type ConfigurationReason = 'blank' | 'unknown' | 'missing' | 'invalid';

const REASON_DESCRIPTIONS: Record<ConfigurationReason, string> = {
  blank: 'empty tool name',
  unknown: 'unknown tool',
  missing: 'missing required setting',
  invalid: 'invalid setting',
};

interface ConfigurationIssue {
  setting: ConfigurationSetting;
  reason: ConfigurationReason;
  position?: number;
  message?: string;
}

/** Diagnostics contain public setting names, stable codes, positions and fixed guidance only. */
export class ConfigurationError extends Error {
  constructor(readonly issues: readonly ConfigurationIssue[]) {
    const details = issues.map(
      ({ setting, reason, position, message }) =>
        `${setting}: ${message ?? REASON_DESCRIPTIONS[reason]}${position === undefined ? '' : ` at position ${position}`}`,
    );
    super(`Invalid configuration:\n  - ${details.join('\n  - ')}`);
  }
}

/** Fully validated, normalized application configuration. */
export interface AppConfig {
  transport: 'stdio' | 'http';
  host: string;
  port: number;
  apiUrl: string;
  apiKey: string;
  mcpAuthToken?: string;
  /** Extra browser origins allowed to call POST /mcp, beyond loopback. */
  allowedOrigins: string[];
  /** Additional bare Host names or IPs accepted by POST /mcp. */
  allowedHosts: string[];
  /** Operator override: permit a non-loopback bind without MCP_AUTH_TOKEN. */
  allowUnauthenticatedExposure: boolean;
  requestTimeoutMs: number;
  selectedTools: ReadonlySet<ToolName>;
}

/**
 * Parse and validate the process environment.
 * @throws Error with a multi-line, human-readable summary when validation fails.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    // The flat schema uses public environment variable names as its keys.
    const settings = new Set(
      parsed.error.issues.map(({ path }) => path[0] as ConfigurationSetting),
    );
    throw new ConfigurationError(
      Array.from(settings, (setting) => ({
        setting,
        reason: env[setting] === undefined ? 'missing' : 'invalid',
        message: CONFIG_HINTS[setting],
      })),
    );
  }

  const value = parsed.data;
  const allowUnauthenticatedExposure =
    value.ALLOW_UNAUTHENTICATED_EXPOSURE === 'true' || value.ALLOW_UNAUTHENTICATED_EXPOSURE === '1';

  // Safe-by-default exposure guard: refuse to start an HTTP server that is both
  // reachable beyond this machine AND unauthenticated, unless the operator has
  // explicitly acknowledged it. This is the single change that prevents an
  // accidental `HOST=0.0.0.0` from publishing full control of a SimpleLogin
  // account to the LAN / internet with no credential.
  if (
    value.TRANSPORT === 'http' &&
    !isLoopbackHost(value.HOST) &&
    !value.MCP_AUTH_TOKEN &&
    !allowUnauthenticatedExposure
  ) {
    throw new ConfigurationError([
      {
        setting: 'MCP_AUTH_TOKEN',
        reason: 'invalid',
        message:
          'A non-loopback HTTP bind requires authentication. Set MCP_AUTH_TOKEN, bind HOST to loopback, or use ALLOW_UNAUTHENTICATED_EXPOSURE only behind another access boundary. See SECURITY.md.',
      },
    ]);
  }

  return {
    transport: value.TRANSPORT,
    host: value.HOST,
    port: value.PORT,
    apiUrl: value.SL_API_URL,
    apiKey: value.SL_API_KEY,
    mcpAuthToken: value.MCP_AUTH_TOKEN,
    allowedOrigins: parseOrigins(value.MCP_ALLOWED_ORIGINS),
    allowedHosts: parseAllowedHosts(value.MCP_ALLOWED_HOSTS),
    allowUnauthenticatedExposure,
    requestTimeoutMs: value.SL_REQUEST_TIMEOUT_MS,
    selectedTools: resolveToolSelection(value),
  };
}

const knownTools: ReadonlySet<string> = new Set(TOOL_NAMES);

function resolveToolSelection(config: z.infer<typeof ConfigSchema>): ReadonlySet<ToolName> {
  const errors: ConfigurationIssue[] = [];
  function parseList(setting: 'SIMPLELOGIN_ENABLED_TOOLS' | 'SIMPLELOGIN_DISABLED_TOOLS') {
    const raw = config[setting];
    if (raw === undefined) return undefined;

    const names = new Set<string>();
    for (const [index, element] of raw.split(',').entries()) {
      const name = element.trim();
      if (!name) {
        errors.push({ setting, reason: 'blank', position: index + 1 });
      } else if (!knownTools.has(name)) {
        errors.push({ setting, reason: 'unknown', position: index + 1 });
      } else {
        names.add(name);
      }
    }
    return names;
  }

  const enabled = parseList('SIMPLELOGIN_ENABLED_TOOLS');
  const disabled = parseList('SIMPLELOGIN_DISABLED_TOOLS');
  if (errors.length) throw new ConfigurationError(errors);

  const selected = TOOL_NAMES.filter(
    (name) => (!enabled || enabled.has(name)) && !disabled?.has(name),
  );
  return new Set(selected);
}

/** Split a comma-separated origin allowlist into trimmed, non-empty entries. */
function parseOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

function parseAllowedHosts(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  const hosts: string[] = [];
  const issues: ConfigurationIssue[] = [];
  for (const [index, entry] of raw.split(',').entries()) {
    const host = normalizeHostName(entry.trim());
    if (!host) {
      issues.push({
        setting: 'MCP_ALLOWED_HOSTS',
        reason: 'invalid',
        position: index + 1,
        message: 'invalid host name',
      });
    } else {
      hosts.push(host);
    }
  }
  if (issues.length) throw new ConfigurationError(issues);
  return hosts;
}

function isHttpUrl(value: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isValidHostSetting(host: string): boolean {
  if (!host.startsWith('[') && !host.endsWith(']')) return true;
  return (
    host.startsWith('[') &&
    host.endsWith(']') &&
    !host.includes('%') &&
    isIP(host.slice(1, -1)) === 6
  );
}

/** Node's listener expects an IPv6 address without the authority brackets. */
function normalizeBindHost(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}
