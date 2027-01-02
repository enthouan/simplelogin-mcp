/**
 * Public tool surface checks: registered names, annotations, schema field
 * descriptions, bounded reads, and documentation/catalog drift protection.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import prettier from 'prettier';
import { describe, expect, it, vi } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { SimpleLoginClient, type FetchLike } from '../src/client/simplelogin.js';
import { buildServer } from '../src/server.js';
import {
  CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT,
  LIST_PAGE_SIZE,
  TOOL_CATALOG,
  TOOL_NAMES,
  loadToolInputArguments,
  loadRegisteredToolMetadata,
  renderDockerMcpToolsJson,
  renderToolCatalogMarkdown,
  type ToolAnnotations,
  type ToolName,
} from '../src/tools/catalog.js';
import { registerAllTools } from '../src/tools/index.js';

interface SchemaWithDescription {
  description?: string;
  safeParse(value: unknown): { success: boolean };
}

interface RegisteredToolOptions {
  title?: string;
  description?: string;
  annotations?: ToolAnnotations;
  inputSchema?: { shape: Record<string, SchemaWithDescription> };
  outputSchema?: SchemaWithDescription;
}

interface RegisteredTool {
  name: string;
  options: RegisteredToolOptions;
  handler: (
    args: Record<string, unknown>,
    ctx: { mcpReq: { signal: AbortSignal } },
  ) => Promise<CallToolResult> | CallToolResult;
}

const toolContext = { mcpReq: { signal: new AbortController().signal } };

function captureRegisteredTools(client: Record<string, unknown> = {}): RegisteredTool[] {
  const tools: RegisteredTool[] = [];
  const server = {
    registerTool(
      name: string,
      options: RegisteredToolOptions,
      handler: RegisteredTool['handler'],
    ): void {
      tools.push({ name, options, handler });
    },
  };

  registerAllTools(server as unknown as McpServer, client as unknown as SimpleLoginClient);
  return tools;
}

function toolByName(tools: RegisteredTool[], name: string): RegisteredTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Missing registered tool ${name}`);
  return tool;
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

function readRepoFile(path: string): string {
  return readFileSync(join(process.cwd(), path), 'utf8');
}

function stableJson(value: unknown): string {
  if (value === null || ['boolean', 'number', 'string'].includes(typeof value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  throw new TypeError(`Cannot serialize ${typeof value} as canonical JSON`);
}

async function withMcpClient<T>(
  simpleLoginClient: SimpleLoginClient | Record<string, unknown>,
  run: (client: Client) => Promise<T>,
  selectedTools?: ReadonlySet<string>,
): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer(simpleLoginClient as unknown as SimpleLoginClient, selectedTools);
  const client = new Client({ name: 'public-contract-test', version: '1.0.0' });

  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

describe('registered tool surface', () => {
  it('keeps simultaneous server instances independent', async () => {
    await withMcpClient(
      {},
      async (aliases) => {
        await withMcpClient(
          {},
          async (mailboxes) => {
            expect((await aliases.listTools()).tools.map((tool) => tool.name)).toEqual([
              'alias_get',
            ]);
            expect((await mailboxes.listTools()).tools.map((tool) => tool.name)).toEqual([
              'mailbox_list',
            ]);
          },
          new Set(['mailbox_list']),
        );
      },
      new Set(['alias_get']),
    );
  });

  it('registers every expected stable tool name in order and no unexpected names', () => {
    const tools = captureRegisteredTools();

    expect(tools.map((tool) => tool.name)).toEqual(TOOL_NAMES);
    for (const toolName of TOOL_NAMES) {
      expect(toolName).toMatch(/^[a-z]+(?:_[a-z]+)*$/);
    }
  });

  it('has useful titles, descriptions, complete schema descriptions, and catalog annotations', () => {
    const tools = captureRegisteredTools();

    for (const [index, tool] of tools.entries()) {
      const catalogEntry = TOOL_CATALOG[index]!;
      expect(tool.options.title?.trim(), `${tool.name} title`).toBeTruthy();
      expect(tool.options.description?.trim(), `${tool.name} description`).toBeTruthy();
      expect(tool.options.annotations).toEqual(catalogEntry.annotations);
      expect(tool.options.outputSchema, `${tool.name} output schema`).toBeDefined();

      for (const [fieldName, schema] of Object.entries(tool.options.inputSchema?.shape ?? {})) {
        expect(schema.description?.trim(), `${tool.name}.${fieldName}`).toBeTruthy();
      }
    }
  });

  it('marks read-only, destructive, and idempotent mutation tools correctly', () => {
    const tools = captureRegisteredTools();
    const namesWith = (predicate: (annotations: ToolAnnotations) => boolean): string[] =>
      tools
        .filter((tool) => tool.options.annotations && predicate(tool.options.annotations))
        .map((tool) => tool.name);

    expect(namesWith((annotations) => annotations.readOnlyHint)).toEqual(
      TOOL_CATALOG.filter((tool) => tool.annotations.readOnlyHint).map((tool) => tool.name),
    );
    expect(namesWith((annotations) => annotations.destructiveHint)).toEqual([
      'alias_update',
      'alias_delete',
      'alias_set_enabled',
      'contact_set_blocked',
      'contact_delete',
      'mailbox_delete',
      'custom_domain_update',
    ]);
    expect(
      namesWith((annotations) => !annotations.readOnlyHint && annotations.idempotentHint),
    ).toEqual([
      'alias_update',
      'alias_set_enabled',
      'contact_set_blocked',
      'custom_domain_update',
      'notification_mark_read',
      'settings_update',
    ]);
  });

  it('derives public input summaries from the registered Zod schemas', async () => {
    const tools = captureRegisteredTools();
    const inputsByName = await loadToolInputArguments();

    expect([...inputsByName.keys()]).toEqual(TOOL_NAMES);
    for (const tool of tools) {
      const expected = Object.entries(tool.options.inputSchema?.shape ?? {}).map(
        ([name, schema]) => ({
          name,
          required: !schema.safeParse(undefined).success,
          description: schema.description?.trim(),
        }),
      );
      expect(inputsByName.get(tool.name as ToolName), tool.name).toEqual(expected);
    }
  });

  it('derives public usage details from the registered tool descriptions', async () => {
    const tools = captureRegisteredTools();
    const metadataByName = await loadRegisteredToolMetadata();

    expect([...metadataByName.keys()]).toEqual(TOOL_NAMES);
    for (const tool of tools) {
      expect(metadataByName.get(tool.name as ToolName)?.description, tool.name).toBe(
        tool.options.description?.trim(),
      );
      expect(metadataByName.get(tool.name as ToolName)?.outputSchema, tool.name).toBe(
        tool.options.outputSchema,
      );
    }
  });

  it.each([
    {
      name: 'alias_list',
      args: {},
      upstream: { aliases: [] },
      summary: '{ aliases: [...] }',
      expected: { aliases: [] },
    },
    {
      name: 'alias_domains_list',
      args: {},
      upstream: [{ domain: 'example.test', is_custom: true }],
      summary: '[{ domain, is_custom }]',
      expected: [{ domain: 'example.test', is_custom: true }],
    },
    {
      name: 'alias_update',
      args: { alias_id: 7, pinned: true },
      upstream: {},
      summary: '{ ok: true }',
      expected: { ok: true },
    },
    {
      name: 'contact_create',
      args: { alias_id: 7, contact: 'person@example.test' },
      upstream: { existed: true },
      summary: 'contact object or { existed: true }',
      expected: { existed: true },
    },
    {
      name: 'mailbox_delete',
      args: { mailbox_id: 7, transfer_aliases_to: 9, confirm: true },
      upstream: { deleted: true },
      summary: '{ deleted }',
      expected: { deleted: true },
    },
    {
      name: 'custom_domain_trash_list',
      args: { custom_domain_id: 7, limit: 1 },
      upstream: {
        aliases: [
          { alias: 'first@example.test', deletion_timestamp: 2 },
          { alias: 'second@example.test', deletion_timestamp: 1 },
        ],
      },
      summary: '{ aliases, page_id, limit, returned, total, more }',
      expected: {
        aliases: [{ alias: 'first@example.test', deletion_timestamp: 2 }],
        page_id: 0,
        limit: 1,
        returned: 1,
        total: 2,
        more: true,
      },
    },
    {
      name: 'notification_mark_read',
      args: { notification_id: 7 },
      upstream: { done: true },
      summary: '{ done }',
      expected: { done: true },
    },
  ])(
    'matches the $name output summary to a result delivered over MCP',
    async ({ name, args, upstream, summary, expected }) => {
      const fetcher = vi.fn<FetchLike>();
      if (name === 'mailbox_delete') {
        // The handler checks both mailboxes before transferring aliases.
        fetcher.mockResolvedValueOnce(
          Response.json({
            mailboxes: [
              { id: 7, email: 'old@example.test', default: false, creation_timestamp: 1 },
              {
                id: 9,
                email: 'new@example.test',
                default: true,
                verified: true,
                creation_timestamp: 2,
              },
            ],
          }),
        );
      }
      fetcher.mockResolvedValueOnce(Response.json(upstream));
      const simpleLogin = new SimpleLoginClient({
        apiUrl: 'https://sl.example.test',
        apiKey: 'synthetic-catalog-key',
        timeoutMs: 1000,
        fetch: fetcher,
      });
      const result = await withMcpClient(simpleLogin, (client) =>
        client.callTool({ name, arguments: args }),
      );
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(textOf(result))).toEqual(expected);
      expect(TOOL_CATALOG.find((tool) => tool.name === name)?.output).toBe(summary);
    },
  );

  it('freezes the exact public listTools contract at the MCP protocol boundary', async () => {
    const tools = await withMcpClient({}, async (client) => (await client.listTools()).tools);

    expect(tools).toHaveLength(27);
    expect(tools.map((tool) => tool.name)).toEqual(TOOL_NAMES);

    const publicContract = tools.map((tool) => ({
      name: tool.name,
      title: tool.title ?? null,
      description: tool.description ?? null,
      annotations: tool.annotations ?? null,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema ?? null,
    }));
    const digest = createHash('sha256').update(stableJson(publicContract)).digest('hex');
    const interfaceOnly = publicContract.map(({ description: _description, ...tool }) => tool);

    // Inputs stay unchanged; each tool adds a normalized public success output schema.
    expect(digest).toBe('8302c8b94d6593c55669683dda1d36289fd2511e33e7bc45428f4f4aec5e9f1a');
    // Descriptions can evolve independently. Output schema additions still change the callable interface.
    expect(createHash('sha256').update(stableJson(interfaceOnly)).digest('hex')).toBe(
      'df752df40bf9f94bc08286bd8f1a78a70986c90b7e36fff372b2a4ffc2751bc8',
    );
  });

  it('renders Docker argument metadata matching the current MCP protocol schemas', async () => {
    const tools = await withMcpClient({}, async (client) => (await client.listTools()).tools);
    const generated = JSON.parse(await renderDockerMcpToolsJson()) as {
      name: string;
      arguments?: {
        name: string;
        type: string;
        items?: { type: string };
        desc: string;
        optional?: boolean;
      }[];
    }[];

    expect(generated.map((tool) => tool.name)).toEqual(tools.map((tool) => tool.name));
    for (const tool of tools) {
      const args = generated.find((entry) => entry.name === tool.name)?.arguments ?? [];
      const properties = tool.inputSchema.properties ?? {};
      expect(args.map((arg) => arg.name).sort(), tool.name).toEqual(Object.keys(properties).sort());
      for (const arg of args) {
        const property = properties[arg.name] as {
          type: string | string[];
          items?: { type: string };
          description: string;
        };
        const types = Array.isArray(property.type) ? property.type : [property.type];
        expect(
          types.filter((type) => type !== 'null'),
          `${tool.name}.${arg.name}`,
        ).toEqual([arg.type]);
        expect(arg.items).toEqual(
          property.type === 'array' ? { type: property.items?.type } : undefined,
        );
        expect(arg.desc).toBe(property.description);
        expect(Boolean(arg.optional)).toBe(!(tool.inputSchema.required ?? []).includes(arg.name));
      }
    }
  });

  it('enforces literal confirm=true for every permanent-delete tool over MCP', async () => {
    const deleteCalls: string[] = [];
    const fakeClient = {
      deleteAlias: () => {
        deleteCalls.push('alias_delete');
        return Promise.resolve({ deleted: true });
      },
      deleteContact: () => {
        deleteCalls.push('contact_delete');
        return Promise.resolve({ deleted: true });
      },
      deleteMailbox: () => {
        deleteCalls.push('mailbox_delete');
        return Promise.resolve({ deleted: true });
      },
    };
    const deletionCases = [
      { name: 'alias_delete', arguments: { alias_id: 1 } },
      { name: 'contact_delete', arguments: { contact_id: 1 } },
      {
        name: 'mailbox_delete',
        arguments: { mailbox_id: 1, transfer_aliases_to: 2 },
      },
    ] as const;

    await withMcpClient(fakeClient, async (client) => {
      for (const deletion of deletionCases) {
        const missing = await client.callTool(deletion);
        expect(missing.isError, `${deletion.name} missing confirm`).toBe(true);

        const rejected = await client.callTool({
          ...deletion,
          arguments: { ...deletion.arguments, confirm: false },
        });
        expect(rejected.isError, `${deletion.name} confirm=false`).toBe(true);

        const accepted = await client.callTool({
          ...deletion,
          arguments: { ...deletion.arguments, confirm: true },
        });
        expect(accepted.isError, `${deletion.name} confirm=true`).not.toBe(true);
      }
    });

    expect(deleteCalls).toEqual(['alias_delete', 'contact_delete', 'mailbox_delete']);
  });
});

describe('account info over MCP', () => {
  it('returns a redacted tool error when SimpleLogin rejects the configured API key', async () => {
    const apiKey = 'synthetic-account-key-sentinel';
    const fetcher = vi
      .fn<FetchLike>()
      .mockResolvedValue(Response.json({ error: `Wrong api key (${apiKey})` }, { status: 401 }));
    const simpleLogin = new SimpleLoginClient({
      apiUrl: 'https://sl.example.test',
      apiKey,
      timeoutMs: 1000,
      fetch: fetcher,
    });

    await withMcpClient(simpleLogin, async (client) => {
      const result = await client.callTool({ name: 'account_get_info', arguments: {} });
      expect(JSON.stringify(result).includes(apiKey)).toBe(false);
      expect(result).toEqual({
        isError: true,
        content: [
          {
            type: 'text',
            text: 'SimpleLogin API error (HTTP 401) on /api/user_info: Wrong api key ([REDACTED])',
          },
        ],
      });
    });

    expect(fetcher).toHaveBeenCalledOnce();
    const [url, request] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe('https://sl.example.test/api/user_info');
    expect(request?.method).toBe('GET');
    expect(new Headers(request?.headers).get('Authentication') === apiKey).toBe(true);
  });
});

describe('paginated and bounded reads', () => {
  it('documents page_id, page size, and default page for server-paginated tools', () => {
    const tools = captureRegisteredTools();

    for (const toolName of [
      'alias_list',
      'alias_activity_list',
      'contact_list',
      'notification_list',
    ]) {
      const tool = toolByName(tools, toolName);
      const pageSchema = tool.options.inputSchema?.shape['page_id'];
      expect(pageSchema, `${toolName}.page_id`).toBeTruthy();
      expect(pageSchema?.description, `${toolName}.page_id description`).toContain('Defaults to 0');
      expect(pageSchema?.description, `${toolName}.page_id description`).toContain(
        `${LIST_PAGE_SIZE}`,
      );
      expect(tool.options.description, `${toolName} description`).toContain('page_id');
      expect(tool.options.description, `${toolName} description`).toContain(`${LIST_PAGE_SIZE}`);
    }
  });

  it('documents page_id, limit, and bounds for the locally paged trash tool', () => {
    const tool = toolByName(captureRegisteredTools(), 'custom_domain_trash_list');

    const pageSchema = tool.options.inputSchema?.shape['page_id'];
    expect(pageSchema, 'custom_domain_trash_list.page_id').toBeTruthy();
    expect(pageSchema?.description).toContain('defaults to 0');

    const limitSchema = tool.options.inputSchema?.shape['limit'];
    expect(limitSchema, 'custom_domain_trash_list.limit').toBeTruthy();
    expect(limitSchema?.description).toContain(`${CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT}`);

    expect(tool.options.description).toContain('page_id');
    expect(tool.options.description).toContain('limit');
    expect(tool.options.description).toContain('max');
  });

  it('defaults paginated handlers to page 0', async () => {
    const calls: Record<string, unknown[]> = {};
    const trashCalls: number[] = [];
    const tools = captureRegisteredTools({
      listAliases: (params: unknown) => {
        calls['alias_list'] = [params];
        return Promise.resolve({ aliases: [] });
      },
      listAliasActivities: (params: unknown) => {
        calls['alias_activity_list'] = [params];
        return Promise.resolve({ activities: [] });
      },
      listAliasContacts: (params: unknown) => {
        calls['contact_list'] = [params];
        return Promise.resolve({ contacts: [] });
      },
      listNotifications: (params: unknown) => {
        calls['notification_list'] = [params];
        return Promise.resolve({ more: false, notifications: [] });
      },
    });

    await toolByName(tools, 'alias_list').handler({}, toolContext);
    await toolByName(tools, 'alias_activity_list').handler({ alias_id: 7 }, toolContext);
    await toolByName(tools, 'contact_list').handler({ alias_id: 7 }, toolContext);
    await toolByName(tools, 'notification_list').handler({}, toolContext);
    await toolByName(
      captureRegisteredTools({
        getCustomDomainTrash: (customDomainId: number) => {
          trashCalls.push(customDomainId);
          return Promise.resolve({ aliases: [] });
        },
      }),
      'custom_domain_trash_list',
    ).handler({ custom_domain_id: 3 }, toolContext);

    expect(calls['alias_list']).toEqual([{ pageId: 0, filter: undefined, query: undefined }]);
    expect(calls['alias_activity_list']).toEqual([{ aliasId: 7, pageId: 0 }]);
    expect(calls['contact_list']).toEqual([{ aliasId: 7, pageId: 0 }]);
    expect(calls['notification_list']).toEqual([{ pageId: 0 }]);
    expect(trashCalls).toEqual([3]);
  });

  it('caps the unpaginated custom-domain trash result by default', async () => {
    const aliases = Array.from({ length: CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT + 5 }, (_, index) => ({
      alias: `deleted-${index}@example.com`,
      deletion_timestamp: index,
    }));
    const tools = captureRegisteredTools({
      getCustomDomainTrash: (customDomainId: number) => {
        expect(customDomainId).toBe(3);
        return Promise.resolve({ aliases });
      },
    });

    const result = await toolByName(tools, 'custom_domain_trash_list').handler(
      { custom_domain_id: 3 },
      toolContext,
    );
    const payload = JSON.parse(textOf(result)) as {
      aliases: unknown[];
      page_id: number;
      limit: number;
      returned: number;
      total: number;
      more: boolean;
    };

    expect(payload.aliases).toHaveLength(CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT);
    expect(payload.page_id).toBe(0);
    expect(payload.limit).toBe(CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT);
    expect(payload.returned).toBe(CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT);
    expect(payload.total).toBe(aliases.length);
    expect(payload.more).toBe(true);
  });

  it('honors an explicit smaller custom-domain trash limit and page', async () => {
    const aliases = [
      { alias: 'first@example.com', deletion_timestamp: 1 },
      { alias: 'second@example.com', deletion_timestamp: 2 },
      { alias: 'third@example.com', deletion_timestamp: 3 },
    ];
    const tools = captureRegisteredTools({
      getCustomDomainTrash: () => Promise.resolve({ aliases }),
    });

    const result = await toolByName(tools, 'custom_domain_trash_list').handler(
      { custom_domain_id: 3, page_id: 1, limit: 2 },
      toolContext,
    );
    const payload = JSON.parse(textOf(result)) as {
      aliases: typeof aliases;
      page_id: number;
      limit: number;
      returned: number;
      total: number;
      more: boolean;
    };

    expect(payload.aliases).toEqual(aliases.slice(2, 4));
    expect(payload.page_id).toBe(1);
    expect(payload.limit).toBe(2);
    expect(payload.returned).toBe(1);
    expect(payload.total).toBe(3);
    expect(payload.more).toBe(false);
  });
});

describe('public docs coverage', () => {
  it('keeps the README concise and points to the generated tool catalog', () => {
    const readme = readRepoFile('README.md');

    expect(readme).toContain('[TOOL_CATALOG.md](TOOL_CATALOG.md)');
    expect(readme).not.toMatch(/\| `alias_[^`]+`\s+\|/);
  });

  it('generates the complete reference even with ambient tool settings', async () => {
    try {
      vi.stubEnv('SIMPLELOGIN_ENABLED_TOOLS', 'alias_get');
      const rendered = await renderToolCatalogMarkdown();
      vi.stubEnv('SIMPLELOGIN_DISABLED_TOOLS', 'invalid_tool');
      expect(await renderToolCatalogMarkdown()).toBe(rendered);
      const dockerTools = JSON.parse(await renderDockerMcpToolsJson()) as { name: string }[];
      expect(dockerTools.map((tool) => tool.name)).toEqual(TOOL_NAMES);
      expect([...(await loadRegisteredToolMetadata()).keys()]).toEqual(TOOL_NAMES);
      const formatted = await prettier.format(rendered, { parser: 'markdown' });
      expect(readRepoFile('TOOL_CATALOG.md')).toBe(formatted);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
