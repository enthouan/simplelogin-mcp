/** Exercise SDK v2 protocol negotiation over production stdio and HTTP listeners. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import {
  Client,
  InMemoryResponseCacheStore,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import {
  isValidReadOnlyStatsResult,
  runReadOnlyCompatibility,
} from '../src/smoke/compatibility.js';
import { connectMcpSmokeClient, parseCliConfig } from '../src/smoke/live.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES } from '../src/tools/catalog.js';
import { VERSION } from '../src/version.js';

const host = '127.0.0.1';
const apiKey = 'sdk-v2-fixture-key';
const authToken = 'sdk-v2-fixture-token';
const entrypoint = ['--import', 'tsx', 'src/index.ts'];
const protocolCases = [
  { era: 'legacy', mode: 'legacy' as const, version: '2025-11-25' },
  { era: 'modern', mode: { pin: '2026-07-28' } as const, version: '2026-07-28' },
] as const;
const transports = ['stdio', 'http'] as const;

let upstream: Server;
let apiUrl: string;
let statsRequests = 0;
let delayedStats = false;
let cancelledUpstream = 0;
let upstreamHits: string[] = [];
let statsMode: 'success' | 'upstream-error' | 'malformed' = 'success';

beforeAll(async () => {
  upstream = createServer((request, response) => {
    upstreamHits.push(`${request.method} ${request.url}`);
    if (request.url === '/api/stats') {
      statsRequests += 1;
      if (delayedStats) {
        request.on('aborted', () => (cancelledUpstream += 1));
        response.on('close', () => {
          if (!response.writableEnded) cancelledUpstream += 1;
        });
        return;
      }
      if (statsMode === 'upstream-error') {
        response.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': '1',
        });
        response.end(JSON.stringify({ error: 'synthetic upstream failure' }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify(
          statsMode === 'malformed'
            ? { nb_alias: 'invalid', nb_block: 1, nb_forward: 8, nb_reply: 2 }
            : { nb_alias: 3, nb_block: 1, nb_forward: 8, nb_reply: 2 },
        ),
      );
      return;
    }
    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'fixture route missing' }));
  });
  upstream.listen(0, host);
  await once(upstream, 'listening');
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local fixture listener');
  apiUrl = `http://${host}:${address.port}`;
});

afterAll(async () => {
  if (upstream.listening) await upstream[Symbol.asyncDispose]();
});

beforeEach(() => {
  statsRequests = 0;
  delayedStats = false;
  cancelledUpstream = 0;
  upstreamHits = [];
  statsMode = 'success';
});

function serverEnvironment(
  transport: (typeof transports)[number],
  port?: number,
  selection: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '',
    ASTRO_TELEMETRY_DISABLED: '1',
    TRANSPORT: transport,
    HOST: host,
    PORT: String(port ?? 3000),
    SL_API_KEY: apiKey,
    SL_API_URL: apiUrl,
    MCP_AUTH_TOKEN: authToken,
    SL_REQUEST_TIMEOUT_MS: '10000',
    ...selection,
  };
}

async function unusedPort(): Promise<number> {
  const probe = createServer();
  probe.listen(0, host);
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP listener');
  const port = address.port;
  await probe[Symbol.asyncDispose]();
  return port;
}

async function waitForHealth(url: URL, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`HTTP server exited with ${child.exitCode}`);
    const timeoutMs = Math.max(1, Math.min(750, deadline - Date.now()));
    try {
      const response = await fetch(new URL('/health', url), {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return;
    } catch {
      // Retry only while the just-started loopback listener is coming up.
    }
    const remaining = deadline - Date.now();
    if (remaining > 0)
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining)));
  }
  throw new Error('HTTP server did not become healthy');
}

async function withSdkClient<T>(
  transport: (typeof transports)[number],
  mode: 'legacy' | { pin: string },
  run: (
    client: Client,
    responses: Response[],
    httpDisconnect?: { disconnect: () => void; reset: () => void },
  ) => Promise<T>,
  selection: Record<string, string> = {},
  sharedCache?: InMemoryResponseCacheStore,
  sharedClient?: Client,
): Promise<T> {
  let child: ChildProcess | undefined;
  let client: Client | undefined;
  const responses: Response[] = [];
  let connection = new AbortController();
  const httpDisconnect = {
    disconnect: () => connection.abort('synthetic-http-disconnect'),
    reset: () => {
      connection = new AbortController();
    },
  };
  try {
    let clientTransport: StdioClientTransport | StreamableHTTPClientTransport;
    if (transport === 'stdio') {
      clientTransport = new StdioClientTransport({
        command: process.execPath,
        args: entrypoint,
        cwd: process.cwd(),
        env: serverEnvironment('stdio', undefined, selection),
        stderr: 'pipe',
      });
    } else {
      const port = await unusedPort();
      const url = new URL(`http://${host}:${port}/mcp`);
      child = spawn(process.execPath, entrypoint, {
        cwd: process.cwd(),
        env: serverEnvironment('http', port, selection),
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      await waitForHealth(url, child);
      clientTransport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${authToken}` } },
        fetch: async (input, init) => {
          const signal = init?.signal
            ? AbortSignal.any([init.signal, connection.signal])
            : connection.signal;
          const response = await fetch(input, { ...init, signal });
          responses.push(response.clone());
          return response;
        },
      });
    }
    client =
      sharedClient ??
      new Client(
        {
          name: 'simplelogin-mcp-sdk-v2-test',
          version: '1.0.0',
        },
        {
          versionNegotiation: { mode, probe: { timeoutMs: 10_000 } },
          responseCacheStore: sharedCache,
        },
      );
    await client.connect(clientTransport);
    return await run(client, responses, transport === 'http' ? httpDisconnect : undefined);
  } finally {
    if (client) await client.close().catch(() => undefined);
    if (child?.exitCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
  }
}

describe.each(transports)('SDK v2 over real %s transport', (transport) => {
  it.each(protocolCases)(
    'negotiates $era and serves reads as JSON',
    async ({ mode, era, version }) => {
      await withSdkClient(transport, mode, async (client, responses) => {
        expect(client.getProtocolEra()).toBe(era);
        expect(client.getNegotiatedProtocolVersion()).toBe(version);
        expect(client.getServerVersion()).toEqual({ name: 'simplelogin-mcp', version: VERSION });
        expect(client.getServerCapabilities()?.tools).toBeDefined();
        const tools = (await client.listTools()).tools;
        expect(tools.map((tool) => tool.name)).toEqual(TOOL_NAMES);

        const result = await client.callTool({ name: 'account_get_stats', arguments: {} });
        expect(result.isError).not.toBe(true);
        expect(isValidReadOnlyStatsResult(result)).toBe(true);
        expect(
          JSON.parse(result.content[0]?.type === 'text' ? result.content[0].text : ''),
        ).toEqual({
          nb_alias: 3,
          nb_block: 1,
          nb_forward: 8,
          nb_reply: 2,
        });
        expect(statsRequests).toBe(1);

        if (transport === 'http') {
          expect(responses.length).toBeGreaterThan(0);
          expect(
            responses.every((response) => response.headers.get('mcp-session-id') === null),
          ).toBe(true);
          const requestResponses = responses.filter((response) => response.status === 200);
          expect(requestResponses.length).toBeGreaterThan(0);
          expect(
            requestResponses.every((response) =>
              response.headers.get('content-type')?.startsWith('application/json'),
            ),
          ).toBe(true);
        }
      });
    },
    30000,
  );

  it.each(protocolCases)(
    'keeps $era upstream and malformed execution failures separate from structured success',
    async ({ mode }) => {
      for (const failureMode of ['upstream-error', 'malformed'] as const) {
        statsMode = failureMode;
        await withSdkClient(transport, mode, async (client) => {
          const result = await client.callTool({ name: 'account_get_stats', arguments: {} });
          expect(result.isError, failureMode).toBe(true);
          expect(result.structuredContent, failureMode).toBeUndefined();
          expect(statsRequests, failureMode).toBe(1);
        });
        statsRequests = 0;
        statsMode = 'success';
      }
    },
    30000,
  );

  const selections: readonly {
    name: string;
    env: Record<string, string>;
    names: readonly string[];
  }[] = [
    { name: 'default', env: {}, names: TOOL_NAMES },
    {
      name: 'enabled-only',
      env: { SIMPLELOGIN_ENABLED_TOOLS: 'alias_list,account_get_stats' },
      names: ['alias_list', 'account_get_stats'],
    },
    {
      name: 'disabled-only',
      env: { SIMPLELOGIN_DISABLED_TOOLS: 'alias_delete' },
      names: TOOL_NAMES.filter((name) => name !== 'alias_delete'),
    },
    {
      name: 'overlap',
      env: {
        SIMPLELOGIN_ENABLED_TOOLS: 'alias_list,alias_get,alias_activity_list',
        SIMPLELOGIN_DISABLED_TOOLS: 'alias_activity_list',
      },
      names: ['alias_list', 'alias_get'],
    },
    {
      name: 'empty',
      env: {
        SIMPLELOGIN_ENABLED_TOOLS: 'alias_get',
        SIMPLELOGIN_DISABLED_TOOLS: 'alias_get',
      },
      names: [],
    },
  ];

  it.each(protocolCases)(
    'preserves all five tool selections with $era protocol negotiation',
    async ({ mode }) => {
      for (const selection of selections) {
        await withSdkClient(
          transport,
          mode,
          async (client, responses) => {
            expect(client.getServerCapabilities()?.tools).toBeDefined();
            const tools = (await client.listTools()).tools;
            expect(
              tools.map((tool) => tool.name),
              selection.name,
            ).toEqual(selection.names);
            if (transport === 'http' && mode !== 'legacy') {
              const firstBody = (await responses.at(-1)!.clone().json()) as {
                result?: {
                  ttlMs?: unknown;
                  cacheScope?: unknown;
                  tools?: { name: string }[];
                };
              };
              expect(firstBody.result).toMatchObject({
                ttlMs: 0,
                cacheScope: 'private',
              });
              expect(firstBody.result?.tools?.map((tool) => tool.name)).toEqual(selection.names);
              const beforeSecondList = responses.length;
              await client.listTools();
              expect(responses).toHaveLength(beforeSecondList + 1);
              const secondBody = (await responses.at(-1)!.clone().json()) as {
                result?: Record<string, unknown>;
              };
              expect(secondBody.result).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
            }
            const before = upstreamHits.length;
            const unknown = await client
              .callTool({ name: 'unknown_tool', arguments: {} })
              .catch((error: unknown) => error);
            expect(unknown).toMatchObject({ code: -32602, message: 'Tool not found' });
            if (!selection.names.includes('alias_delete')) {
              const hidden = await client
                .callTool({ name: 'alias_delete', arguments: { alias_id: 7, confirm: true } })
                .catch((error: unknown) => error);
              expect(hidden).toMatchObject({ code: -32602, message: 'Tool not found' });
            }
            expect(upstreamHits.slice(before), selection.name).toEqual([]);
            if (selection.names.includes('account_get_stats')) {
              const result = await client.callTool({ name: 'account_get_stats', arguments: {} });
              expect(result.isError).not.toBe(true);
              expect(upstreamHits.slice(before)).toEqual(['GET /api/stats']);
            }
          },
          selection.env,
        );
      }
    },
    30000,
  );

  it.each(protocolCases)(
    'isolates same-version shared-cache selections and reconnected discovery in $era mode',
    async ({ mode }) => {
      const cache = new InMemoryResponseCacheStore();
      const client = new Client(
        { name: 'simplelogin-mcp-shared-cache-test', version: '1.0.0' },
        {
          versionNegotiation: { mode, probe: { timeoutMs: 10_000 } },
          responseCacheStore: cache,
        },
      );
      await withSdkClient(
        transport,
        mode,
        async (client) => {
          expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['alias_list']);
        },
        { SIMPLELOGIN_ENABLED_TOOLS: 'alias_list' },
        cache,
        client,
      );
      await withSdkClient(
        transport,
        mode,
        async (client) => {
          expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([]);
        },
        {
          SIMPLELOGIN_ENABLED_TOOLS: 'alias_get',
          SIMPLELOGIN_DISABLED_TOOLS: 'alias_get',
        },
        cache,
        client,
      );
      await withSdkClient(
        transport,
        mode,
        async (client) => {
          expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
            'mailbox_list',
          ]);
        },
        { SIMPLELOGIN_ENABLED_TOOLS: 'mailbox_list' },
        cache,
        client,
      );
    },
    30000,
  );

  it.each(protocolCases)(
    'cancels an in-flight SimpleLogin read in $era mode',
    async ({ mode }) => {
      await withSdkClient(transport, mode, async (client, _responses, httpDisconnect) => {
        delayedStats = true;
        const controller = new AbortController();
        const pending = client.callTool(
          { name: 'account_get_stats', arguments: {} },
          { signal: transport === 'stdio' ? controller.signal : undefined, timeout: 5000 },
        );
        await vi.waitFor(() => expect(statsRequests).toBe(1), { timeout: 3000 });
        if (transport === 'http') httpDisconnect?.disconnect();
        else controller.abort('synthetic-client-cancel-reason');
        await expect(pending).rejects.toThrow();
        await vi.waitFor(() => expect(cancelledUpstream).toBeGreaterThan(0), { timeout: 3000 });
        delayedStats = false;
        httpDisconnect?.reset();
        const recovered = await client.callTool({ name: 'account_get_stats', arguments: {} });
        expect(recovered.isError).not.toBe(true);
        expect(statsRequests).toBe(2);
        expect(upstreamHits).toEqual(['GET /api/stats', 'GET /api/stats']);
      });
    },
    15000,
  );
});

it.each(protocolCases)(
  'fails closed before a stdio read for $era when selectors hide, narrow, empty, or invalidate the catalog',
  async ({ era }) => {
    const connect = async (selection: Record<string, string> = {}) => {
      const config = parseCliConfig(['--transport', 'stdio', '--protocol-mode', era], {
        SL_API_KEY: apiKey,
        SL_API_URL: apiUrl,
        ...selection,
      });
      return runReadOnlyCompatibility({
        transports: ['stdio'],
        protocolMode: era,
        clientFactory: (selectedTransport) =>
          connectMcpSmokeClient(selectedTransport, config, { discardServerStderr: true }),
      });
    };

    statsRequests = 0;
    const fullCatalog = await connect();
    expect(fullCatalog.ok).toBe(true);
    expect(fullCatalog.summaries[0]?.toolDiscovery).toMatchObject({
      expected: TOOL_NAMES.length,
      discovered: TOOL_NAMES.length,
      exactMatch: true,
    });
    expect(statsRequests).toBe(1);

    const selectorCases: readonly { name: string; selection: Record<string, string> }[] = [
      { name: 'excluded stats', selection: { SIMPLELOGIN_DISABLED_TOOLS: 'account_get_stats' } },
      {
        name: 'subset catalog',
        selection: { SIMPLELOGIN_ENABLED_TOOLS: 'account_get_stats,alias_list' },
      },
      {
        name: 'empty catalog',
        selection: {
          SIMPLELOGIN_ENABLED_TOOLS: 'account_get_stats',
          SIMPLELOGIN_DISABLED_TOOLS: 'account_get_stats',
        },
      },
      { name: 'invalid selector', selection: { SIMPLELOGIN_ENABLED_TOOLS: 'not_a_tool' } },
      { name: 'blank selector', selection: { SIMPLELOGIN_ENABLED_TOOLS: '  ' } },
      { name: 'empty selector', selection: { SIMPLELOGIN_ENABLED_TOOLS: '' } },
    ];

    for (const selectorCase of selectorCases) {
      statsRequests = 0;
      const summary = await connect(selectorCase.selection);
      expect(summary.ok, selectorCase.name).toBe(false);
      expect(summary.summaries[0]?.stats, selectorCase.name).toBe('not_called');
      expect(statsRequests, selectorCase.name).toBe(0);
    }
  },
  60000,
);

it('accepts modern discovery metadata on raw stdio while SDK clients negotiate through the probe sibling', async () => {
  const child = spawn(process.execPath, ['dist/index.js'], {
    cwd: process.cwd(),
    env: serverEnvironment('stdio'),
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  try {
    const responseLine = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Raw stdio discovery timed out')), 10_000);
      lines.once('line', (line) => {
        clearTimeout(timer);
        resolve(line);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Raw stdio server exited before discovery'));
      });
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'server/discover',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'raw-stdio-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      })}\n`,
    );
    const raw = JSON.parse(await responseLine) as {
      result?: {
        supportedVersions?: unknown;
        resultType?: unknown;
        _meta?: Record<string, unknown>;
      };
    };
    expect(raw.result).toMatchObject({
      resultType: 'complete',
      supportedVersions: ['2026-07-28'],
      _meta: {
        'io.modelcontextprotocol/serverInfo': {
          name: 'simplelogin-mcp',
          version: VERSION,
        },
      },
    });
  } finally {
    lines.close();
    if (child.exitCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
  }
}, 15000);
