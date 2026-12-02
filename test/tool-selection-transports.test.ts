/** Exercise the real entry point with isolated child environments and a local SimpleLogin fixture. */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js';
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

async function withHttpServer<T>(env: Environment, run: (url: URL) => Promise<T>): Promise<T> {
  const port = await unusedPort();
  const child = spawn(process.execPath, entrypoint, {
    env: { ...env, HOST: host, PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  try {
    await vi.waitFor(() => expect(stderr).toContain('server listening'), { timeout: 8000 });
    return await run(new URL(`http://${host}:${port}/mcp`));
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
}

async function withClient<T>(env: Environment, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'tool-selection-test', version: '1.0.0' });
  async function connected(transport: StdioClientTransport | StreamableHTTPClientTransport) {
    try {
      await client.connect(transport, { timeout: 8000 });
      return await run(client);
    } finally {
      await client.close();
    }
  }

  if (env['TRANSPORT'] === 'stdio') {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: entrypoint,
      env,
      stderr: 'ignore',
    });
    return connected(transport);
  }
  return withHttpServer(env, (url) =>
    connected(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${authToken}` } },
      }),
    ),
  );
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
) {
  const before = requests.length;
  const result = await client.request({ method: 'tools/call', params: tool }, CallToolResultSchema);
  expect(result).toMatchObject({ isError: true });
  expect(JSON.stringify(result.content)).toMatch(
    new RegExp(`Tool ${tool.name} (?:not found|disabled)`),
  );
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

  it('advertises all 27 tools in canonical order by default', () => {
    expect(defaults).toHaveLength(27);
    expect(defaults.map((tool) => tool.name)).toEqual(TOOL_NAMES);
  });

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

  it('applies exclusions to an enabled tool on every request', async () => {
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
      await expectSelection(client, ['alias_list', 'alias_get']);
      expect(requests).toEqual([]);
    });
  }, 15000);

  it.each([
    ['misspelled_tool', /SIMPLELOGIN_DISABLED_TOOLS.*misspelled_tool/s],
    [inspection.join(','), /SIMPLELOGIN_DISABLED_TOOLS.*zero tools/s],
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
  await withHttpServer(environment('http', 'http://127.0.0.1:9', enabled), async (url) => {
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
