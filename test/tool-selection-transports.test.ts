/** Exercise the real entry point with isolated child environments and a local SimpleLogin fixture. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createInterface } from 'node:readline';
import {
  CallToolResultSchema,
  InitializeResultSchema,
  JSONRPCResultResponseSchema,
  LATEST_PROTOCOL_VERSION,
  ListToolsResultSchema,
  type CallToolRequest,
  type JSONRPCNotification,
  type JSONRPCRequest,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TOOL_NAMES } from '../src/tools/catalog.js';

const host = '127.0.0.1';
const apiKey = 'selection-test-api-key';
const authToken = 'selection-test-bearer-token';
const entrypoint = ['--import', 'tsx', 'src/index.ts'];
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

async function withServer<T>(
  env: Environment,
  run: (exchange: Exchange, url?: URL) => Promise<T>,
): Promise<T> {
  const port = env['TRANSPORT'] === 'http' ? await unusedPort() : undefined;
  const url = port ? new URL(`http://${host}:${port}/mcp`) : undefined;
  const child = spawn(process.execPath, entrypoint, {
    env: port ? { ...env, HOST: host, PORT: String(port) } : env,
    stdio: 'pipe',
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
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
  try {
    if (url)
      await vi.waitFor(() => expect(stderr).toContain('server listening'), { timeout: 8000 });
    return await run(exchange, url);
  } finally {
    child.kill('SIGTERM');
    await closed;
    lines.close();
  }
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

async function withClient<T>(env: Environment, run: (client: Client) => Promise<T>): Promise<T> {
  return withServer(env, async (exchange) => run(await connect(exchange)));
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
  let upstream: Server;
  let apiUrl: string;
  let defaults: Tool[];
  const requests: string[] = [];

  beforeAll(async () => {
    upstream = createServer((req, res) => {
      const route = `${req.method} ${req.url}`;
      requests.push(route);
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
    defaults = await withClient(
      environment(mode, apiUrl),
      async (client) => (await client.listTools()).tools,
    );
    expect(requests).toEqual([]);
  }, 15000);
  afterAll(async () => {
    if (upstream.listening) await upstream[Symbol.asyncDispose]();
  });
  beforeEach(() => {
    requests.length = 0;
  });

  async function expectSelection(client: Client, names: string[]) {
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual(names);
    expect(tools).toEqual(defaults.filter((tool) => names.includes(tool.name)));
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
      await withClient(environment(mode, apiUrl, selection), async (client) => {
        await expectSelection(client, names);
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

  it.each([
    ['misspelled_tool', /SIMPLELOGIN_DISABLED_TOOLS.*misspelled_tool/s],
    ['alias_get,,alias_list', /SIMPLELOGIN_DISABLED_TOOLS.*position 2/s],
  ] as const)(
    'exits before readiness with only stderr when excluding %s',
    async (excluded, diagnostic) => {
      const env = environment(mode, apiUrl, {
        ...enabled,
        SIMPLELOGIN_DISABLED_TOOLS: excluded,
      });
      const result = spawnSync(process.execPath, entrypoint, {
        env: { ...env, HOST: host, PORT: String(await unusedPort()) },
        encoding: 'utf8',
        timeout: 8000,
        killSignal: 'SIGKILL',
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(diagnostic);
      expect(result.stderr).not.toMatch(/server (?:ready|listening)/);
      expect(result.stderr).not.toContain(apiKey);
      expect(result.stderr).not.toContain(authToken);
      expect(requests).toEqual([]);
    },
    15000,
  );
});

it('keeps bearer and Origin checks on the restricted HTTP endpoint', async () => {
  await withServer(environment('http', 'http://127.0.0.1:9', enabled), async (_exchange, url) => {
    if (!url) throw new Error('Expected an HTTP endpoint');
    for (const [headers, status] of [
      [{}, 401],
      [{ Authorization: 'Bearer wrong' }, 401],
      [{ Authorization: `Bearer ${authToken}`, Origin: 'https://untrusted.example' }, 403],
    ] as const) {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(response.status).toBe(status);
    }
  });
}, 15000);
