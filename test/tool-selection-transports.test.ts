/** Exercise the real entry point with isolated child environments and a local SimpleLogin fixture. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import {
  CallToolResultSchema,
  InitializeResultSchema,
  JSONRPCMessageSchema,
  JSONRPCResultResponseSchema,
  ListToolsResultSchema,
} from '@modelcontextprotocol/core';
import {
  LATEST_PROTOCOL_VERSION,
  type CallToolRequest,
  type JSONRPCNotification,
  type JSONRPCRequest,
  type Tool,
} from '@modelcontextprotocol/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigurationError } from '../src/config.js';
import { TOOL_NAMES } from '../src/tools/catalog.js';
import { VERSION } from '../src/version.js';

const host = '127.0.0.1';
const apiKey = 'selection-test-api-key';
const authToken = 'selection-test-bearer-token';
const pastedSecret = 'unrelated-private-value';
const entrypoint = ['--import', 'tsx', 'src/index.ts'];
const utcTimestamp: unknown = expect.stringMatching(
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
);
const inspection = ['alias_list', 'alias_get', 'alias_activity_list'];
const enabled = { SIMPLELOGIN_ENABLED_TOOLS: inspection.join(',') };
const disabled = { SIMPLELOGIN_DISABLED_TOOLS: 'alias_delete' };
const confirmedDelete = { name: 'alias_delete', arguments: { alias_id: 7, confirm: true } };
const alias = {
  id: 7,
  email: 'alias@example.test',
  enabled: true,
  creation_timestamp: 0,
  nb_block: 0,
  nb_forward: 0,
  nb_reply: 0,
  mailboxes: [],
};

type Mode = 'stdio' | 'http';
type Environment = Record<string, string>;
type ExpectedIssue = Omit<ConfigurationError['issues'][number], 'message'> & { message?: unknown };

let upstream: Server;
let apiUrl: string;
const requests: string[] = [];
const apiAuthenticationObserved: boolean[] = [];
const bearerForwardedUpstream: boolean[] = [];
let echoAuthSecretsInStatsError = false;

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const route = `${req.method} ${req.url}`;
    requests.push(route);
    if (route === 'GET /api/stats') {
      apiAuthenticationObserved.push(req.headers['authentication'] === apiKey);
      bearerForwardedUpstream.push(req.headers.authorization !== undefined);
      if (echoAuthSecretsInStatsError) {
        res.writeHead(429, `rate limited ${authToken}`, {
          'Content-Type': 'application/json',
          'Retry-After': authToken,
        });
        res.end(JSON.stringify({ error: `upstream ${apiKey} ${authToken}` }));
        return;
      }
    }
    const fixtures: Record<string, unknown> = {
      'GET /api/v2/aliases?page_id=0': { aliases: [alias] },
      'GET /api/aliases/7': alias,
      'GET /api/stats': { nb_alias: 1, nb_block: 0, nb_forward: 2, nb_reply: 0 },
      'GET /api/user_info': {
        name: 'Fixture',
        email: 'fixture@example.test',
        is_premium: false,
        in_trial: false,
      },
      'GET /api/aliases/7/activities?page_id=0': { activities: [] },
    };
    const denied = route === 'GET /api/aliases/8';
    res.writeHead(denied ? 403 : route in fixtures ? 200 : 404, {
      'Content-Type': 'application/json',
    });
    res.end(
      JSON.stringify(denied ? { error: `permission denied for ${apiKey}` } : fixtures[route]),
    );
  });
  apiUrl = `http://${host}:${await listen(upstream)}`;
});

afterAll(async () => {
  if (upstream.listening) await upstream[Symbol.asyncDispose]();
});

beforeEach(() => {
  requests.length = 0;
  apiAuthenticationObserved.length = 0;
  bearerForwardedUpstream.length = 0;
  echoAuthSecretsInStatsError = false;
});

async function listen(server: Server): Promise<number> {
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP listener');
  return address.port;
}

async function unusedPort(): Promise<number> {
  const socket = createServer();
  const port = await listen(socket);
  await socket[Symbol.asyncDispose]();
  return port;
}

type Exchange = (message: JSONRPCRequest | JSONRPCNotification) => Promise<unknown>;

async function failedStartup(env: Environment): Promise<string> {
  const child = spawn(process.execPath, entrypoint, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8000,
    killSignal: 'SIGKILL',
  });
  const [exit, stdout, stderr] = await Promise.all([
    once(child, 'close'),
    text(child.stdout),
    text(child.stderr),
  ]);
  expect(exit).toEqual([1, null]);
  expect(stdout).toBe('');
  return stderr;
}

async function expectConfigurationFailure(env: Environment, issues: ExpectedIssue[]) {
  const stderr = await failedStartup(env);
  const lines = stderr.split('\n');
  expect(lines).toHaveLength(2);
  expect(lines[1]).toBe('');
  const record = JSON.parse(lines[0]!) as { timestamp: string; issues: unknown[] };
  expect(record).toEqual({
    timestamp: utcTimestamp,
    level: 'error',
    event: 'configuration_error',
    issues,
  });
  expect(new Date(record.timestamp).toISOString()).toBe(record.timestamp);
  expect(record.issues.length).toBeGreaterThan(0);
  for (const secret of [pastedSecret, apiKey, authToken]) expect(stderr).not.toContain(secret);
  expect(requests).toEqual([]);
}

async function withServer<T>(
  env: Environment,
  run: (exchange: Exchange, ready: unknown, url?: URL, readStderr?: () => string) => Promise<T>,
): Promise<T> {
  const port = env['TRANSPORT'] === 'http' ? await unusedPort() : undefined;
  const url = port ? new URL(`http://${host}:${port}/mcp`) : undefined;
  const child = spawn(process.execPath, entrypoint, {
    env: port ? { ...env, HOST: host, PORT: String(port) } : env,
    stdio: 'pipe',
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const exchange: Exchange = async (message) => {
    if (url) {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Mcp-Protocol-Version': LATEST_PROTOCOL_VERSION,
        },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(8000),
      });
      expect(response.status).toBe('id' in message ? 200 : 202);
      return 'id' in message ? response.json() : undefined;
    }
    const reply =
      'id' in message ? once(lines, 'line', { signal: AbortSignal.timeout(8000) }) : undefined;
    child.stdin.write(`${JSON.stringify(message)}\n`);
    return reply && (JSON.parse((await reply)[0] as string) as unknown);
  };
  let result: T;
  let ready: unknown;
  try {
    await vi.waitFor(() => expect(stderr).toContain('\n'), { timeout: 8000 });
    ready = JSON.parse(stderr.split('\n')[0]!);
    expect(ready).toMatchObject({
      event: 'server_ready',
      server: 'simplelogin-mcp',
      version: VERSION,
      transport: env['TRANSPORT'],
      timestamp: utcTimestamp,
    });
    expect(stdout).toBe('');
    result = await run(exchange, ready, url, () => stderr);
  } finally {
    child.kill('SIGTERM');
    await closed;
    lines.close();
  }
  const readyEvents = stderr
    .trimEnd()
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as { event?: string })
    .filter((record) => record.event === 'server_ready');
  expect(readyEvents).toEqual([ready]);
  expect(stderr).not.toMatch(/\[simplelogin-mcp\] info: server (?:ready|listening)/);
  if (url) {
    expect(stdout).toBe('');
  } else {
    expect(stdout.endsWith('\n')).toBe(true);
    for (const line of stdout.slice(0, -1).split('\n'))
      JSONRPCMessageSchema.parse(JSON.parse(line));
  }
  return result;
}

async function connect(exchange: Exchange) {
  let nextId = 0;
  async function request(method: string, params?: JSONRPCRequest['params']) {
    const id = ++nextId;
    const response = JSONRPCResultResponseSchema.parse(
      await exchange({ jsonrpc: '2.0', id, method, params }),
    );
    expect(response.id).toBe(id);
    return response.result;
  }
  const init = InitializeResultSchema.parse(
    await request('initialize', {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'tool-selection-test', version: '1.0.0' },
    }),
  );
  expect(init.capabilities.tools).toBeDefined();
  await exchange({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return {
    listTools: async () => ListToolsResultSchema.parse(await request('tools/list')),
    callTool: async (params: CallToolRequest['params']) =>
      CallToolResultSchema.parse(await request('tools/call', params)),
    rawCall: (params: CallToolRequest['params'], id: string | number) =>
      exchange({ jsonrpc: '2.0', id, method: 'tools/call', params }),
  };
}

type Client = Awaited<ReturnType<typeof connect>>;

async function withClient<T>(
  env: Environment,
  run: (client: Client, ready: unknown) => Promise<T>,
): Promise<T> {
  return withServer(env, async (exchange, ready) => run(await connect(exchange), ready));
}

function environment(mode: Mode, upstream: string, selection: Environment = {}): Environment {
  return {
    TRANSPORT: mode,
    SL_API_KEY: apiKey,
    SL_API_URL: upstream,
    MCP_AUTH_TOKEN: authToken,
    ...selection,
  };
}

// Send the request directly even if tools/list omitted it. The SDK must reject the name
// before argument validation or the handler's first (locally observed) upstream request.
async function expectExcluded(
  client: Client,
  tool: { name: string; arguments: Record<string, unknown> },
  requests: string[],
  id: number | string = 7,
) {
  const before = requests.length;
  expect(await client.rawCall(tool, id)).toEqual({
    jsonrpc: '2.0',
    id,
    error: { code: -32602, message: 'Tool not found' },
  });
  expect(requests).toHaveLength(before);
}

describe.each(['stdio', 'http'] as const)('%s tool selection', (mode) => {
  let defaults: Tool[];

  beforeAll(async () => {
    const before = requests.length;
    defaults = await withClient(
      environment(mode, apiUrl),
      async (client) => (await client.listTools()).tools,
    );
    expect(requests).toHaveLength(before);
  }, 15000);

  async function expectSelection(client: Client, names: string[]) {
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual(names);
    expect(tools).toEqual(defaults.filter((tool) => names.includes(tool.name)));
    return tools.map((tool) => tool.name);
  }

  const info = 'account_get_info';
  const stats = 'account_get_stats';
  const accounts = { SIMPLELOGIN_ENABLED_TOOLS: `${info},${stats}` };
  const withoutStats = { SIMPLELOGIN_DISABLED_TOOLS: stats };
  const cases: [string, Environment, string[]][] = [
    ['default', {}, TOOL_NAMES],
    ['allow only', accounts, [info, stats]],
    ['disable only', withoutStats, TOOL_NAMES.filter((name) => name !== stats)],
    ['partial overlap', { ...accounts, ...withoutStats }, [info]],
    ['full overlap', { SIMPLELOGIN_ENABLED_TOOLS: info, SIMPLELOGIN_DISABLED_TOOLS: info }, []],
  ];

  it.each(cases)(
    'lists and dispatches the complete %s catalog',
    async (_label, selection, names) => {
      expect(defaults).toHaveLength(27);
      await withClient(environment(mode, apiUrl, selection), async (client, ready) => {
        const listed = await expectSelection(client, names);
        expect(ready).toMatchObject({
          level: listed.length ? 'info' : 'warn',
          tool_count: listed.length,
          tools: listed.toSorted(),
        });
        expect(requests).toEqual([]);
        for (const [name, route] of [
          [stats, 'GET /api/stats'],
          [info, 'GET /api/user_info'],
        ] as const) {
          const params = { name, arguments: {} };
          if (names.includes(name)) {
            const before = requests.length;
            const result = await client.callTool(params);
            expect(result.isError).not.toBe(true);
            expect(requests.slice(before)).toEqual([route]);
          } else {
            await expectExcluded(client, params, requests);
          }
        }
        if (!names.includes('settings_get')) {
          await expectExcluded(client, { name: 'settings_get', arguments: {} }, requests);
          await expectExcluded(client, confirmedDelete, requests);
        }
        await expectExcluded(
          client,
          { name: 'missing_tool', arguments: {} },
          requests,
          'unknown-name',
        );
        await expectSelection(client, names);
      });
    },
    15000,
  );

  it('advertises and calls the three alias inspection tools and rejects other names', async () => {
    await withClient(environment(mode, apiUrl, enabled), async (client) => {
      await expectSelection(client, inspection);
      await expectExcluded(client, confirmedDelete, requests);
      expect(requests).toEqual([]);
      for (const [name, args, payload] of [
        ['alias_list', {}, { aliases: [alias] }],
        ['alias_get', { alias_id: 7 }, alias],
        ['alias_activity_list', { alias_id: 7 }, { activities: [] }],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError).not.toBe(true);
        expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(payload, null, 2) }]);
      }
      const invalid = await client.callTool({
        name: 'alias_get',
        arguments: { alias_id: 'invalid' },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid.content)).toContain('alias_id');
      expect(requests).toEqual([
        'GET /api/v2/aliases?page_id=0',
        'GET /api/aliases/7',
        'GET /api/aliases/7/activities?page_id=0',
      ]);

      const forbidden = await client.callTool({ name: 'alias_get', arguments: { alias_id: 8 } });
      expect(forbidden.isError).toBe(true);
      expect(JSON.stringify(forbidden.content)).toContain('HTTP 403');
      expect(JSON.stringify(forbidden.content)).toContain('permission denied for [REDACTED]');
      expect(JSON.stringify(forbidden.content)).not.toContain(apiKey);
    });
  }, 15000);

  it('excludes alias_delete while preserving confirmation on selected delete tools', async () => {
    await withClient(environment(mode, apiUrl, disabled), async (client) => {
      await expectSelection(
        client,
        TOOL_NAMES.filter((name) => name !== 'alias_delete'),
      );
      await expectExcluded(client, confirmedDelete, requests);
      for (const args of [{ contact_id: 7 }, { contact_id: 7, confirm: false }]) {
        const result = await client.callTool({ name: 'contact_delete', arguments: args });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toContain('confirm');
      }
      expect(requests).toEqual([]);
    });
  }, 15000);

  it('keeps overlapping selections isolated across running instances and repeated requests', async () => {
    const env = environment(mode, apiUrl, {
      ...enabled,
      SIMPLELOGIN_DISABLED_TOOLS: 'alias_activity_list',
    });
    await withClient(env, async (client) => {
      await expectSelection(client, ['alias_list', 'alias_get']);
      await expectExcluded(
        client,
        { name: 'alias_activity_list', arguments: { alias_id: 7 } },
        requests,
      );
      await withClient(
        environment(mode, apiUrl, { SIMPLELOGIN_ENABLED_TOOLS: stats }),
        async (other) => {
          await expectSelection(other, [stats]);
          await expectExcluded(other, { name: 'alias_get', arguments: { alias_id: 7 } }, requests);
          await expectExcluded(client, { name: stats, arguments: {} }, requests);
        },
      );
      await expectSelection(client, ['alias_list', 'alias_get']);
      expect(requests).toEqual([]);
    });
  }, 15000);

  describe.each(['SIMPLELOGIN_ENABLED_TOOLS', 'SIMPLELOGIN_DISABLED_TOOLS'] as const)(
    '%s',
    (setting) => {
      it.each([
        ['an explicitly empty selector', '', 'blank', 1],
        ['a whitespace-only selector', '   ', 'blank', 1],
        ['an empty second entry', 'alias_get,,alias_list', 'blank', 2],
        ['a whitespace-only second entry', 'alias_get,   ,alias_list', 'blank', 2],
        ['an unknown second entry', `alias_get,${pastedSecret}`, 'unknown', 2],
      ] as const)(
        'emits one safe configuration error for %s',
        async (_label, value, reason, position) => {
          await expectConfigurationFailure(environment(mode, apiUrl, { [setting]: value }), [
            { setting, reason, position },
          ]);
        },
        15000,
      );
    },
  );

  it('reports an omitted SL_API_KEY as missing', async () => {
    const env = environment(mode, apiUrl);
    delete env['SL_API_KEY'];
    await expectConfigurationFailure(env, [
      {
        setting: 'SL_API_KEY',
        reason: 'missing',
        message: expect.stringContaining('non-empty SimpleLogin API key'),
      },
    ]);
  }, 15000);

  const invalidCases: [string, Environment, ExpectedIssue[]][] = [
    [
      'an explicitly empty SL_API_KEY',
      { SL_API_KEY: '' },
      [
        {
          setting: 'SL_API_KEY',
          reason: 'invalid',
          message: expect.stringContaining('non-empty SimpleLogin API key'),
        },
      ],
    ],
    [
      'multiple invalid entries across both lists',
      {
        SIMPLELOGIN_ENABLED_TOOLS: 'alias_get,alias_get,,alias_list',
        SIMPLELOGIN_DISABLED_TOOLS: `${pastedSecret}, ,${apiKey}`,
      },
      [
        { setting: 'SIMPLELOGIN_ENABLED_TOOLS', reason: 'blank', position: 3 },
        { setting: 'SIMPLELOGIN_DISABLED_TOOLS', reason: 'unknown', position: 1 },
        { setting: 'SIMPLELOGIN_DISABLED_TOOLS', reason: 'blank', position: 2 },
        { setting: 'SIMPLELOGIN_DISABLED_TOOLS', reason: 'unknown', position: 3 },
      ],
    ],
    [
      'an unrecognized exclusion outside the enabled set',
      { ...enabled, SIMPLELOGIN_DISABLED_TOOLS: `alias_get,${pastedSecret}` },
      [{ setting: 'SIMPLELOGIN_DISABLED_TOOLS', reason: 'unknown', position: 2 }],
    ],
    [
      'invalid schema settings',
      { PORT: pastedSecret, SL_API_URL: pastedSecret },
      [
        { setting: 'PORT', reason: 'invalid', message: expect.stringContaining('integer') },
        {
          setting: 'SL_API_URL',
          reason: 'invalid',
          message: expect.stringContaining('http(s) URL'),
        },
      ],
    ],
  ];
  if (mode === 'http') {
    it('emits neither startup event when the listener cannot bind', async () => {
      const stderr = await failedStartup({
        ...environment(mode, apiUrl),
        HOST: host,
        PORT: new URL(apiUrl).port,
      });
      expect(stderr).toContain('EADDRINUSE');
      expect(stderr).not.toMatch(/server_ready|configuration_error/);
      expect(requests).toEqual([]);
    }, 15000);
    invalidCases.push([
      'unauthenticated exposure',
      { HOST: pastedSecret, MCP_AUTH_TOKEN: '' },
      [
        {
          setting: 'MCP_AUTH_TOKEN',
          reason: 'invalid',
          message: expect.stringContaining('non-loopback HTTP'),
        },
      ],
    ]);
  }
  if (mode === 'stdio') {
    // Exceed a pipe buffer to catch forced exit truncating the final record.
    const count = 2048;
    invalidCases.push([
      'a large list',
      { SIMPLELOGIN_DISABLED_TOOLS: ','.repeat(count - 1) },
      Array.from({ length: count }, (_, index) => ({
        setting: 'SIMPLELOGIN_DISABLED_TOOLS',
        reason: 'blank',
        position: index + 1,
      })),
    ]);
  }
  it.each(invalidCases)(
    'emits one safe configuration error for %s',
    async (_label, settings, issues) => {
      await expectConfigurationFailure(environment(mode, apiUrl, settings), issues);
    },
    15000,
  );
});

it('rejects invalid TRANSPORT before choosing a transport', async () => {
  await expectConfigurationFailure(
    { TRANSPORT: pastedSecret, SL_API_KEY: apiKey, SL_API_URL: apiUrl, MCP_AUTH_TOKEN: authToken },
    [{ setting: 'TRANSPORT', reason: 'invalid', message: expect.stringContaining('stdio') }],
  );
}, 15000);

it('keeps malformed modern envelopes and HTTP metadata on the modern validation path', async () => {
  await withServer(environment('http', apiUrl, enabled), async (_exchange, _ready, url) => {
    if (!url) throw new Error('Expected an HTTP endpoint');
    const modernVersion = '2026-07-28';
    let id = 40;
    const modernBody = (
      method = 'tools/list',
      params: Record<string, unknown> = {},
      version: unknown = modernVersion,
    ) => ({
      jsonrpc: '2.0',
      id: id++,
      method,
      params: {
        ...params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientInfo': { name: 'raw-wire-test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    });
    const send = async (
      body: unknown,
      extraHeaders: Record<string, string> = {},
      removeHeaders: string[] = [],
    ): Promise<{ status: number; body: unknown; contentType: string | null }> => {
      const headers = new Headers({
        Authorization: `Bearer ${authToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Mcp-Protocol-Version': modernVersion,
        'Mcp-Method': 'tools/list',
        ...extraHeaders,
      });
      for (const name of removeHeaders) headers.delete(name);
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        body: await response.json(),
        contentType: response.headers.get('content-type'),
      };
    };
    const checkError = async (
      body: unknown,
      headers: Record<string, string>,
      code: number,
      removeHeaders: string[] = [],
    ) => {
      const response = await send(body, headers, removeHeaders);
      expect(response.status).toBe(400);
      expect(response.contentType).toContain('application/json');
      expect(response.body).toMatchObject({
        jsonrpc: '2.0',
        error: { code },
      });
    };

    const valid = await send(modernBody());
    expect(valid.status).toBe(200);
    expect(valid.contentType).toContain('application/json');
    const validBody = valid.body as {
      jsonrpc?: string;
      id?: number;
      result?: {
        resultType?: string;
        ttlMs?: number;
        cacheScope?: string;
        _meta?: Record<string, unknown>;
        tools?: { name: string }[];
      };
    };
    expect(validBody).toMatchObject({
      jsonrpc: '2.0',
      id: 40,
      result: {
        resultType: 'complete',
        ttlMs: 0,
        cacheScope: 'private',
        _meta: {
          'io.modelcontextprotocol/serverInfo': {
            name: 'simplelogin-mcp',
            version: VERSION,
          },
        },
      },
    });
    expect(validBody.result?.tools?.map((tool) => tool.name)).toEqual(inspection);

    const discovery = await send(modernBody('server/discover'), {
      'Mcp-Method': 'server/discover',
    });
    expect(discovery.status).toBe(200);
    expect(discovery.contentType).toContain('application/json');
    expect(discovery.body).toMatchObject({
      jsonrpc: '2.0',
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        ttlMs: 0,
        cacheScope: 'private',
        _meta: {
          'io.modelcontextprotocol/serverInfo': {
            name: 'simplelogin-mcp',
            version: VERSION,
          },
        },
      },
    });

    await checkError(modernBody(), { 'Mcp-Method': 'tools/call' }, -32020);
    await checkError(modernBody(), { 'Mcp-Protocol-Version': modernVersion }, -32020, [
      'Mcp-Method',
    ]);
    await checkError(
      modernBody('tools/call', { name: 'account_get_stats', arguments: {} }),
      { 'Mcp-Method': 'tools/call' },
      -32020,
      ['Mcp-Name'],
    );
    await checkError(modernBody(), {}, -32020, ['Mcp-Protocol-Version']);
    await checkError(modernBody(), { 'Mcp-Protocol-Version': '2025-11-25' }, -32020);
    await checkError(
      modernBody('tools/list', {}, '2030-01-01'),
      { 'Mcp-Protocol-Version': '2030-01-01' },
      -32022,
    );
    await checkError(
      modernBody('tools/call', { name: 'alias_list', arguments: {} }),
      { 'Mcp-Method': 'tools/call', 'Mcp-Name': 'different-name' },
      -32020,
    );
    await checkError(
      {
        jsonrpc: '2.0',
        id: id++,
        method: 'tools/list',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': 20260728 } },
      },
      { 'Mcp-Method': 'tools/list' },
      -32602,
    );
    await checkError(
      { jsonrpc: '2.0', id: id++, method: 'tools/list', params: {} },
      { 'Mcp-Method': 'tools/list' },
      -32602,
    );
    expect(requests).toEqual([]);
  });
}, 15000);

it('keeps bearer and Origin checks on the restricted HTTP endpoint', async () => {
  await withServer(
    environment('http', apiUrl, { SIMPLELOGIN_ENABLED_TOOLS: 'account_get_stats' }),
    async (_exchange, _ready, url) => {
      if (!url) throw new Error('Expected an HTTP endpoint');
      const modernCall = {
        jsonrpc: '2.0',
        id: 90,
        method: 'tools/call',
        params: {
          name: 'account_get_stats',
          arguments: {},
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientInfo': { name: 'security-test', version: '1.0.0' },
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      };
      for (const [headers, status] of [
        [{}, 401],
        [{ Authorization: 'Bearer wrong' }, 401],
        [{ Authorization: `Bearer ${authToken}`, Origin: 'https://untrusted.example' }, 403],
        [{ Authorization: `Bearer ${authToken}`, Origin: 'http://localhost/' }, 403],
        [{ Authorization: `Bearer ${authToken}`, Origin: 'http://user@localhost' }, 403],
      ] as const) {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            'Mcp-Protocol-Version': '2026-07-28',
            'Mcp-Method': 'tools/call',
            'Mcp-Name': 'account_get_stats',
          },
          body: JSON.stringify(modernCall),
        });
        expect(response.status).toBe(status);
      }
      const hostResponse = await new Promise<number>((resolve, reject) => {
        const request = httpRequest(
          url,
          {
            method: 'POST',
            headers: {
              host: 'untrusted.example',
              authorization: `Bearer ${authToken}`,
              'content-type': 'application/json',
              accept: 'application/json',
              'mcp-protocol-version': '2026-07-28',
              'mcp-method': 'tools/call',
              'mcp-name': 'account_get_stats',
            },
          },
          (response) => {
            response.resume();
            response.once('end', () => resolve(response.statusCode ?? 0));
          },
        );
        request.once('error', reject);
        request.end(JSON.stringify(modernCall));
      });
      expect(hostResponse).toBe(403);
      expect(requests).toEqual([]);

      const allowed = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Mcp-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/call',
          'Mcp-Name': 'account_get_stats',
        },
        body: JSON.stringify(modernCall),
      });
      expect(allowed.status).toBe(200);
      const allowedJson: unknown = await allowed.json();
      const allowedBody = allowedJson as {
        result?: { content?: { type?: string; text?: string }[] };
      };
      expect(allowedBody.result?.content?.[0]?.type).toBe('text');
      expect(allowedBody.result?.content?.[0]?.text).toContain('nb_alias');
      expect(requests).toEqual(['GET /api/stats']);
    },
  );
}, 15000);

it.each(['legacy', 'modern'] as const)(
  'redacts configured bearer values echoed by the upstream error and log metadata in %s mode',
  async (protocolMode) => {
    echoAuthSecretsInStatsError = true;
    await withServer(
      environment('http', apiUrl, { SIMPLELOGIN_ENABLED_TOOLS: 'account_get_stats' }),
      async (exchange, _ready, _url, readStderr) => {
        let result: { isError?: boolean; content?: { type: string; text?: string }[] };
        if (protocolMode === 'legacy') {
          const client = await connect(exchange);
          result = await client.callTool({ name: 'account_get_stats', arguments: {} });
        } else {
          if (!_url) throw new Error('Expected an HTTP endpoint');
          const response = await fetch(_url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${authToken}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
              'Mcp-Protocol-Version': '2026-07-28',
              'Mcp-Method': 'tools/call',
              'Mcp-Name': 'account_get_stats',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 91,
              method: 'tools/call',
              params: {
                name: 'account_get_stats',
                arguments: {},
                _meta: {
                  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                  'io.modelcontextprotocol/clientInfo': {
                    name: 'redaction-test',
                    version: '1.0.0',
                  },
                  'io.modelcontextprotocol/clientCapabilities': {},
                },
              },
            }),
          });
          expect(response.status).toBe(200);
          const body = (await response.json()) as {
            result?: { isError?: boolean; content?: { type: string; text?: string }[] };
          };
          result = body.result ?? {};
        }
        await vi.waitFor(() =>
          expect(readStderr?.() ?? '').toContain('SimpleLogin API request failed'),
        );
        const resultText =
          result.content
            ?.filter((block) => block.type === 'text')
            .map((block) => block.text ?? '')
            .join('\n') ?? '';
        const stderr = readStderr?.() ?? '';

        expect(result.isError).toBe(true);
        for (const secret of [apiKey, authToken]) {
          expect(resultText).not.toContain(secret);
          expect(stderr).not.toContain(secret);
        }
        expect(stderr).toContain('[REDACTED]');
        expect(apiAuthenticationObserved).toEqual([true]);
        expect(bearerForwardedUpstream).toEqual([false]);
        expect(requests).toEqual(['GET /api/stats']);
      },
    );
  },
  15000,
);
