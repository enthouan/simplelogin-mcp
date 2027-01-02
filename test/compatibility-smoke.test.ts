import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { TOOL_NAMES } from '../src/tools/catalog.js';
import {
  isValidReadOnlyStatsResult,
  runReadOnlyCompatibility,
  runReadOnlyCompatibilityCli,
} from '../src/smoke/compatibility.js';
import type {
  SmokeMcpClient,
  SmokeProtocolEvidence,
  SmokeProtocolMode,
  SmokeTransport,
} from '../src/smoke/live.js';
import { connectMcpSmokeClient, parseCliConfig } from '../src/smoke/live.js';

class FixtureClient implements SmokeMcpClient {
  readonly calls: string[] = [];
  closed = false;

  constructor(
    private readonly evidence: SmokeProtocolEvidence,
    private readonly names: string[] = [...TOOL_NAMES],
    private readonly failStats = false,
    private readonly statsResultOverride?: unknown,
  ) {}

  getProtocolEvidence(): SmokeProtocolEvidence {
    return this.evidence;
  }

  listTools(): Promise<string[]> {
    this.calls.push('tools/list');
    return Promise.resolve([...this.names]);
  }

  callTool<T extends Record<string, unknown> = Record<string, unknown>>(
    name: string,
    _args: Record<string, unknown> = {},
  ): Promise<T> {
    this.calls.push(name);
    if (name !== 'account_get_stats') return Promise.reject(new Error('unexpected tool call'));
    if (this.failStats)
      return Promise.reject(new Error('synthetic account detail must not be reported'));
    return Promise.resolve({
      nb_alias: 922337,
      nb_block: 2,
      nb_forward: 3,
      nb_reply: 4,
      synthetic_private_value: 'fixture-only',
    } as unknown as T);
  }

  callToolResult(name: string): Promise<unknown> {
    this.calls.push(name);
    if (name !== 'account_get_stats') return Promise.reject(new Error('unexpected tool call'));
    if (this.failStats)
      return Promise.reject(new Error('synthetic account detail must not be reported'));
    if (this.statsResultOverride !== undefined) return Promise.resolve(this.statsResultOverride);
    const result = {
      nb_alias: 922337,
      nb_block: 2,
      nb_forward: 3,
      nb_reply: 4,
      synthetic_private_value: 'fixture-only',
    };
    return Promise.resolve({
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: result,
    });
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

const protocolCases: readonly {
  mode: SmokeProtocolMode;
  version: '2025-11-25' | '2026-07-28';
}[] = [
  { mode: 'legacy', version: '2025-11-25' },
  { mode: 'modern', version: '2026-07-28' },
];
const transports: readonly SmokeTransport[] = ['stdio', 'http'];

async function startRedirectFixture(status: 307 | 308): Promise<{
  server: Server;
  url: string;
  hits: string[];
  close: () => Promise<void>;
}> {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? '');
    if (request.url === '/mcp') {
      response.writeHead(status, { Location: '/other' });
      response.end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback fixture');
  return {
    server,
    url: `http://127.0.0.1:${address.port}/mcp`,
    hits,
    close: async () => {
      if (server.listening) await server[Symbol.asyncDispose]();
    },
  };
}

describe('read-only protocol compatibility smoke', () => {
  it.each([
    {
      name: 'different valid JSON text',
      result: {
        isError: false,
        structuredContent: { nb_alias: 1, nb_block: 2, nb_forward: 3, nb_reply: 4 },
        content: [
          {
            type: 'text',
            text: JSON.stringify({ nb_alias: 9, nb_block: 2, nb_forward: 3, nb_reply: 4 }),
          },
        ],
      },
    },
    {
      name: 'empty text content',
      result: {
        isError: false,
        structuredContent: { nb_alias: 1, nb_block: 2, nb_forward: 3, nb_reply: 4 },
        content: [],
      },
    },
  ])('rejects structured result mismatch with $name', ({ result }) => {
    expect(isValidReadOnlyStatsResult(result)).toBe(false);
  });

  it('accepts only schema-valid structured stats matching the JSON text', () => {
    const stats = { nb_alias: 1, nb_block: 2, nb_forward: 3, nb_reply: 4 };
    expect(
      isValidReadOnlyStatsResult({
        isError: false,
        structuredContent: stats,
        content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }],
      }),
    ).toBe(true);
    expect(
      isValidReadOnlyStatsResult({
        isError: true,
        structuredContent: stats,
        content: [{ type: 'text', text: JSON.stringify(stats, null, 2) }],
      }),
    ).toBe(false);
  });

  it.each(
    protocolCases.flatMap((protocol) =>
      transports.map((transport) => ({ ...protocol, transport })),
    ),
  )(
    'reports negotiated $mode evidence for $transport and calls only account_get_stats',
    async ({ mode, version, transport }) => {
      const client = new FixtureClient({ requested: mode, era: mode, version });
      const summary = await runReadOnlyCompatibility({
        transports: [transport],
        protocolMode: mode,
        clientFactory: () => Promise.resolve(client),
      });

      expect(summary).toMatchObject({
        ok: true,
        protocolMode: mode,
        summaries: [
          {
            transport,
            ok: true,
            protocol: { requested: mode, era: mode, version },
            toolDiscovery: { expected: 27, discovered: 27, exactMatch: true },
            stats: 'ok',
          },
        ],
      });
      expect(client.calls).toEqual(['tools/list', 'account_get_stats']);
      expect(client.closed).toBe(true);
      expect(JSON.stringify(summary)).not.toContain('922337');
      expect(JSON.stringify(summary)).not.toContain('fixture-only');
    },
  );

  it('fails closed on a negotiated era mismatch before discovery or account calls', async () => {
    const client = new FixtureClient({
      requested: 'legacy',
      era: 'modern',
      version: '2026-07-28',
    });
    const summary = await runReadOnlyCompatibility({
      transports: ['http'],
      protocolMode: 'legacy',
      clientFactory: () => Promise.resolve(client),
    });

    expect(summary).toMatchObject({
      ok: false,
      summaries: [
        {
          protocol: { requested: 'legacy', era: 'modern', version: '2026-07-28' },
          toolDiscovery: { expected: 27, exactMatch: false },
          stats: 'not_called',
          failure: 'protocol',
        },
      ],
    });
    expect(client.calls).toEqual([]);
    expect(client.closed).toBe(true);
  });

  it('strips unknown protocol identifiers and account errors from failure evidence', async () => {
    const secret = 'synthetic-untrusted-version-sentinel';
    const client = new FixtureClient({
      requested: 'modern',
      era: 'untrusted-error',
      version: secret,
    } as unknown as SmokeProtocolEvidence);
    const summary = await runReadOnlyCompatibility({
      transports: ['stdio'],
      protocolMode: 'modern',
      clientFactory: () => Promise.resolve(client),
    });

    expect(summary.summaries[0]).toMatchObject({
      protocol: { requested: 'modern' },
      failure: 'protocol',
    });
    expect(JSON.stringify(summary)).not.toContain(secret);
    expect(client.calls).toEqual([]);

    const failingClient = new FixtureClient(
      { requested: 'modern', era: 'modern', version: '2026-07-28' },
      [...TOOL_NAMES],
      true,
    );
    const failedCall = await runReadOnlyCompatibility({
      transports: ['stdio'],
      protocolMode: 'modern',
      clientFactory: () => Promise.resolve(failingClient),
    });
    expect(failedCall.summaries[0]).toMatchObject({
      stats: 'failed',
      failure: 'account_get_stats',
    });
    expect(JSON.stringify(failedCall)).not.toContain('synthetic account detail');
    expect(failingClient.calls).toEqual(['tools/list', 'account_get_stats']);

    const mismatchedResultClient = new FixtureClient(
      { requested: 'modern', era: 'modern', version: '2026-07-28' },
      [...TOOL_NAMES],
      false,
      {
        isError: false,
        structuredContent: { nb_alias: 1, nb_block: 2, nb_forward: 3, nb_reply: 4 },
        content: [
          { type: 'text', text: '{"nb_alias":9,"nb_block":2,"nb_forward":3,"nb_reply":4}' },
        ],
      },
    );
    const mismatch = await runReadOnlyCompatibility({
      transports: ['stdio'],
      protocolMode: 'modern',
      clientFactory: () => Promise.resolve(mismatchedResultClient),
    });
    expect(mismatch.summaries[0]).toMatchObject({
      ok: false,
      stats: 'failed',
      failure: 'account_get_stats',
    });
  });

  it('rejects mutating flags before constructing a client', async () => {
    let factoryCalls = 0;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exitCode = await runReadOnlyCompatibilityCli({
      argv: ['--transport', 'http', '--protocol-mode', 'modern', '--contact', 'create'],
      env: { MCP_AUTH_TOKEN: 'synthetic-http-token' },
      clientFactory: () => {
        factoryCalls++;
        return Promise.resolve(
          new FixtureClient({ requested: 'modern', era: 'modern', version: '2026-07-28' }),
        );
      },
      writeStdout: (output) => stdout.push(output),
      writeStderr: (output) => stderr.push(output),
    });

    expect(exitCode).toBe(1);
    expect(factoryCalls).toBe(0);
    expect(stdout.join('')).toBe('{"ok":false,"error":"invalid_configuration"}\n');
    expect(stderr.join('')).toContain('configuration is invalid');
    expect(stderr.join('')).not.toContain('synthetic-http-token');
  });

  it.each([307, 308] as const)(
    'blocks a same-origin %s redirect in the existing live client before forwarding its bearer',
    async (status) => {
      const fixture = await startRedirectFixture(status);
      try {
        const config = parseCliConfig(
          ['--transport', 'http', '--protocol-mode', 'modern', '--http-url', fixture.url],
          { MCP_AUTH_TOKEN: 'synthetic-redirect-token' },
        );

        await expect(connectMcpSmokeClient('http', config)).rejects.toThrow();
        expect(fixture.hits).toEqual(['/mcp']);
      } finally {
        await fixture.close();
      }
    },
    10_000,
  );

  it.each([307, 308] as const)(
    'keeps read-only compatibility failures sanitized when HTTP returns %s',
    async (status) => {
      const fixture = await startRedirectFixture(status);
      const stdout: string[] = [];
      const stderr: string[] = [];
      try {
        const exitCode = await runReadOnlyCompatibilityCli({
          argv: ['--transport', 'http', '--protocol-mode', 'modern', '--http-url', fixture.url],
          env: { MCP_AUTH_TOKEN: 'synthetic-redirect-token' },
          writeStdout: (output) => stdout.push(output),
          writeStderr: (output) => stderr.push(output),
        });
        const evidence = JSON.parse(stdout.join('')) as {
          ok?: boolean;
          summaries?: {
            transport?: string;
            protocol?: { requested?: string };
            failure?: string;
          }[];
        };

        expect(exitCode).toBe(1);
        expect(evidence).toMatchObject({
          ok: false,
          summaries: [{ transport: 'http', protocol: { requested: 'modern' }, failure: 'connect' }],
        });
        expect(fixture.hits).toEqual(['/mcp']);
        expect(stdout.join('')).not.toContain('synthetic-redirect-token');
        expect(stderr.join('')).toBe('');
      } finally {
        await fixture.close();
      }
    },
    10_000,
  );
});
