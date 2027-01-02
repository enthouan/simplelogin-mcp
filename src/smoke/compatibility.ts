/**
 * @module smoke/compatibility
 * Read-only protocol compatibility checks for explicit MCP versions and transports.
 */
import process from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  connectMcpSmokeClient,
  parseCliConfig,
  parseSmokeArgs,
  protocolEvidenceMatches,
  sanitizeProtocolEvidence,
  type SmokeClientFactory,
  type SmokeProtocolEvidence,
  type SmokeProtocolMode,
  type SmokeTransport,
} from './live.js';
import { TOOL_NAMES } from '../tools/catalog.js';
import { AccountStatsSchema } from '../schemas/account.js';

type TransportChoice = SmokeTransport | 'all';
type FailureStage = 'connect' | 'protocol' | 'discovery' | 'account_get_stats' | 'close';

export interface CompatibilityTransportSummary {
  transport: SmokeTransport;
  ok: boolean;
  protocol: SmokeProtocolEvidence;
  toolDiscovery: { expected: number; discovered?: number; exactMatch: boolean };
  stats: 'not_called' | 'ok' | 'failed';
  failure?: FailureStage;
}

export interface CompatibilityRunSummary {
  ok: boolean;
  protocolMode: SmokeProtocolMode;
  summaries: CompatibilityTransportSummary[];
}

export interface RunReadOnlyCompatibilityOptions {
  transports: readonly SmokeTransport[];
  protocolMode: SmokeProtocolMode;
  clientFactory: SmokeClientFactory;
}

export interface RunReadOnlyCompatibilityCliOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  clientFactory?: SmokeClientFactory;
  writeStdout?: (output: string) => void;
  writeStderr?: (output: string) => void;
}

interface ParsedConfig {
  transports: SmokeTransport[];
  protocolMode: SmokeProtocolMode;
  smokeConfig: ReturnType<typeof parseCliConfig>;
}

export async function runReadOnlyCompatibility(
  options: RunReadOnlyCompatibilityOptions,
): Promise<CompatibilityRunSummary> {
  const summaries: CompatibilityTransportSummary[] = [];

  for (const transport of options.transports) {
    const summary: CompatibilityTransportSummary = {
      transport,
      ok: false,
      protocol: { requested: options.protocolMode },
      toolDiscovery: { expected: TOOL_NAMES.length, exactMatch: false },
      stats: 'not_called',
    };
    let client: Awaited<ReturnType<SmokeClientFactory>> | undefined;
    let stage: FailureStage = 'connect';

    try {
      client = await options.clientFactory(transport);
      stage = 'protocol';
      summary.protocol = sanitizeProtocolEvidence(
        options.protocolMode,
        client.getProtocolEvidence(),
      );
      if (!protocolEvidenceMatches(summary.protocol, options.protocolMode)) {
        summary.failure = 'protocol';
        summaries.push(summary);
        continue;
      }

      stage = 'discovery';
      const names = await client.listTools();
      summary.toolDiscovery.discovered = names.length;
      summary.toolDiscovery.exactMatch =
        names.length === TOOL_NAMES.length &&
        names.every((name, index) => name === TOOL_NAMES[index]);
      if (!summary.toolDiscovery.exactMatch) {
        summary.failure = 'discovery';
        summaries.push(summary);
        continue;
      }
      stage = 'account_get_stats';
      const result = await client.callToolResult('account_get_stats');
      if (!isValidReadOnlyStatsResult(result)) throw new Error('Stats result validation failed');
      summary.stats = 'ok';
      summary.ok = true;
    } catch {
      summary.failure = stage;
      if (stage === 'account_get_stats') summary.stats = 'failed';
    } finally {
      if (client) {
        try {
          await client.close();
        } catch {
          summary.failure ??= 'close';
          summary.ok = false;
        }
      }
    }

    summaries.push(summary);
  }

  return {
    ok: summaries.length === options.transports.length && summaries.every((summary) => summary.ok),
    protocolMode: options.protocolMode,
    summaries,
  };
}

export function isValidReadOnlyStatsResult(result: unknown): boolean {
  if (!isRecord(result) || result['isError'] === true) return false;
  const content = result['content'];
  if (!Array.isArray(content)) return false;
  const textBlocks = content.filter(
    (block): block is { type: 'text'; text: string } =>
      isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string',
  );
  if (textBlocks.length !== 1 || result['structuredContent'] === undefined) return false;

  let textValue: unknown;
  try {
    textValue = JSON.parse(textBlocks[0]!.text) as unknown;
  } catch {
    return false;
  }
  const structuredValue = result['structuredContent'];
  const structured = AccountStatsSchema.safeParse(structuredValue);
  const text = AccountStatsSchema.safeParse(textValue);
  return (
    structured.success &&
    text.success &&
    isDeepStrictEqual(structuredValue, textValue) &&
    isDeepStrictEqual(structured.data, text.data)
  );
}

export async function runReadOnlyCompatibilityCli(
  options: RunReadOnlyCompatibilityCliOptions = {},
): Promise<number> {
  const writeStdout = options.writeStdout ?? ((output) => process.stdout.write(output));
  const writeStderr = options.writeStderr ?? ((output) => process.stderr.write(output));

  try {
    const parsed = parseConfig(
      options.argv ?? process.argv.slice(2),
      options.env ?? process.env,
      options.cwd ?? process.cwd(),
    );
    const summary = await runReadOnlyCompatibility({
      transports: parsed.transports,
      protocolMode: parsed.protocolMode,
      clientFactory:
        options.clientFactory ??
        ((transport) =>
          connectMcpSmokeClient(transport, parsed.smokeConfig, { discardServerStderr: true })),
    });
    writeStdout(`${JSON.stringify(summary, null, 2)}\n`);
    return summary.ok ? 0 : 1;
  } catch {
    writeStderr('Read-only compatibility smoke configuration is invalid.\n');
    writeStdout(`${JSON.stringify({ ok: false, error: 'invalid_configuration' })}\n`);
    return 1;
  }
}

function parseConfig(argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string): ParsedConfig {
  const values = parseSmokeArgs(
    argv,
    new Set(['transport', 'protocol-mode', 'http-url', 'stdio-server', 'timeout-ms']),
  );
  if (env['SMOKE_PRIVATE_RECOVERY_FILE'] || env['SMOKE_CONTACT']) {
    throw new Error('Mutating smoke options are not supported');
  }

  const transportChoice = normalizeTransport(
    values['transport'] ?? env['SMOKE_TRANSPORT'] ?? 'stdio',
  );
  const protocolMode = normalizeProtocolMode(
    values['protocol-mode'] ?? env['SMOKE_PROTOCOL_MODE'] ?? 'modern',
  );
  const configArgs = ['--transport', transportChoice, '--protocol-mode', protocolMode];
  for (const name of ['http-url', 'stdio-server', 'timeout-ms'] as const) {
    const value = values[name];
    if (value !== undefined) configArgs.push(`--${name}`, value);
  }
  const smokeConfig = parseCliConfig(configArgs, env, cwd);
  return {
    transports: transportChoice === 'all' ? ['stdio', 'http'] : [transportChoice],
    protocolMode,
    smokeConfig,
  };
}

function normalizeTransport(value: string): TransportChoice {
  if (value === 'stdio' || value === 'http' || value === 'all') return value;
  throw new Error('Invalid transport');
}

function normalizeProtocolMode(value: string): SmokeProtocolMode {
  if (value === 'legacy' || value === 'modern') return value;
  throw new Error('Invalid protocol mode');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function runCli(): Promise<void> {
  process.exitCode = await runReadOnlyCompatibilityCli();
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  void runCli();
}
