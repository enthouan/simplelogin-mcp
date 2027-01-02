/** Check every public success schema against SDK-advertised wire results. */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import {
  createMcpHandler,
  InMemoryTransport,
  type CallToolResult,
} from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import { SimpleLoginClient } from '../src/client/simplelogin.js';
import { buildServer } from '../src/server.js';
import { TOOL_NAMES, type ToolName } from '../src/tools/catalog.js';

const alias = {
  id: 7,
  email: 'alias@example.test',
  name: null,
  enabled: true,
  creation_timestamp: 1,
  note: null,
  nb_block: 0,
  nb_forward: 2,
  nb_reply: 1,
  mailboxes: [{ id: 3, email: 'inbox@example.test' }],
  latest_activity: null,
  pinned: false,
};
const contact = {
  id: 8,
  contact: 'person@example.test',
  creation_date: 'today',
  creation_timestamp: 2,
  last_email_sent_date: null,
  last_email_sent_timestamp: null,
  reverse_alias: 'reply@example.test',
  reverse_alias_address: 'reply@example.test',
  block_forward: false,
};
const customDomain = {
  id: 9,
  domain_name: 'example.test',
  is_verified: true,
  nb_alias: 2,
  creation_date: 'today',
  creation_timestamp: 3,
  catch_all: false,
  name: null,
  random_prefix_generation: true,
  mailboxes: [{ id: 3, email: 'inbox@example.test' }],
};
const mailbox = {
  id: 3,
  email: 'inbox@example.test',
  default: true,
  creation_timestamp: 4,
  nb_alias: 2,
  verified: true,
};
const setting = {
  alias_generator: 'word',
  notification: true,
  random_alias_default_domain: 'simplelogin.com',
  sender_format: 'AT',
  random_alias_suffix: 'word',
};

interface OutputCase {
  name: ToolName;
  method: string;
  args: Record<string, unknown>;
  value: unknown;
  expected?: unknown;
}

const outputCases: readonly OutputCase[] = [
  { name: 'alias_list', method: 'listAliases', args: {}, value: { aliases: [] } },
  { name: 'alias_get', method: 'getAlias', args: { alias_id: 7 }, value: alias },
  {
    name: 'alias_activity_list',
    method: 'listAliasActivities',
    args: { alias_id: 7 },
    value: {
      activities: [
        {
          action: 'reply',
          from: 'person@example.test',
          to: 'alias@example.test',
          timestamp: 5,
          reverse_alias: 'reply@example.test',
          reverse_alias_address: 'reply@example.test',
        },
      ],
    },
  },
  { name: 'alias_create_random', method: 'createRandomAlias', args: {}, value: alias },
  {
    name: 'alias_create_custom',
    method: 'createCustomAlias',
    args: { alias_prefix: 'work', signed_suffix: 'signed', mailbox_ids: [3] },
    value: alias,
  },
  {
    name: 'alias_update',
    method: 'updateAlias',
    args: { alias_id: 7, note: 'updated' },
    value: { ok: true },
  },
  {
    name: 'alias_delete',
    method: 'deleteAlias',
    args: { alias_id: 7, confirm: true },
    value: { deleted: true },
  },
  {
    name: 'alias_set_enabled',
    method: 'setAliasEnabled',
    args: { alias_id: 7, enabled: false },
    value: { enabled: false },
  },
  {
    name: 'alias_options_get',
    method: 'getAliasOptions',
    args: {},
    value: {
      can_create: true,
      prefix_suggestion: 'work',
      suffixes: [
        { signed_suffix: 'signed', suffix: 'example.test', is_custom: true, is_premium: false },
      ],
      recommendation: null,
    },
  },
  {
    name: 'alias_domains_list',
    method: 'listDomains',
    args: {},
    value: [{ domain: 'simplelogin.com', is_custom: false }],
  },
  {
    name: 'contact_list',
    method: 'listAliasContacts',
    args: { alias_id: 7 },
    value: { contacts: [contact] },
  },
  {
    name: 'contact_create',
    method: 'createContact',
    args: { alias_id: 7, contact: 'person@example.test' },
    value: { existed: true },
  },
  {
    name: 'contact_set_blocked',
    method: 'setContactBlocked',
    args: { alias_id: 7, contact_id: 8, blocked: true },
    value: { block_forward: true },
  },
  {
    name: 'contact_delete',
    method: 'deleteContact',
    args: { contact_id: 8, confirm: true },
    value: { deleted: true },
  },
  {
    name: 'custom_domain_list',
    method: 'listCustomDomains',
    args: {},
    value: { custom_domains: [customDomain] },
  },
  {
    name: 'custom_domain_update',
    method: 'updateCustomDomain',
    args: { custom_domain_id: 9, catch_all: true },
    value: { custom_domain: { ...customDomain, catch_all: true } },
  },
  {
    name: 'custom_domain_trash_list',
    method: 'getCustomDomainTrash',
    args: { custom_domain_id: 9, page_id: 1, limit: 2 },
    value: {
      aliases: [
        { alias: 'first@example.test', deletion_timestamp: 6 },
        { alias: 'second@example.test', deletion_timestamp: 5 },
        { alias: 'third@example.test', deletion_timestamp: 4 },
      ],
    },
    expected: {
      aliases: [{ alias: 'third@example.test', deletion_timestamp: 4 }],
      page_id: 1,
      limit: 2,
      returned: 1,
      total: 3,
      more: false,
    },
  },
  { name: 'mailbox_list', method: 'listMailboxes', args: {}, value: { mailboxes: [mailbox] } },
  {
    name: 'mailbox_create',
    method: 'createMailbox',
    args: { email: 'new@example.test' },
    value: {
      id: 10,
      email: 'new@example.test',
      verified: false,
      default: false,
      creation_timestamp: 7,
      nb_alias: 0,
    },
  },
  {
    name: 'mailbox_update',
    method: 'updateMailbox',
    args: { mailbox_id: 3, set_default: true },
    value: { updated: true },
  },
  {
    name: 'mailbox_delete',
    method: 'deleteMailbox',
    args: { mailbox_id: 10, delete_aliases: true, confirm: true },
    value: { deleted: true },
  },
  {
    name: 'account_get_info',
    method: 'getUserInfo',
    args: {},
    value: { name: null, email: 'fixture@example.test', is_premium: false, in_trial: false },
  },
  {
    name: 'account_get_stats',
    method: 'getStats',
    args: {},
    value: { nb_alias: 2, nb_block: 1, nb_forward: 3, nb_reply: 4 },
  },
  {
    name: 'notification_list',
    method: 'listNotifications',
    args: {},
    value: {
      more: true,
      notifications: [
        { id: 11, title: null, message: 'Fixture notification', read: false, created_at: 'Today' },
      ],
    },
  },
  {
    name: 'notification_mark_read',
    method: 'markNotificationRead',
    args: { notification_id: 11 },
    value: { done: true },
  },
  { name: 'settings_get', method: 'getSettings', args: {}, value: setting },
  {
    name: 'settings_update',
    method: 'updateSettings',
    args: { notification: false },
    value: { ...setting, notification: false },
  },
];

function fakeClientFor(cases: readonly OutputCase[]): Record<string, () => Promise<unknown>> {
  return Object.fromEntries(
    cases.map((fixture) => [fixture.method, () => Promise.resolve(fixture.value)]),
  );
}

function textOf(result: CallToolResult): string {
  const first = result.content[0];
  return first?.type === 'text' ? first.text : '';
}

async function withProtocolClient<T>(
  mode: 'legacy' | 'modern',
  fakeClient: Record<string, () => Promise<unknown>>,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const makeServer = () => buildServer(fakeClient as unknown as SimpleLoginClient);
  const client = new Client(
    { name: 'structured-results-test', version: '1.0.0' },
    { versionNegotiation: { mode: mode === 'legacy' ? 'legacy' : { pin: '2026-07-28' } } },
  );
  if (mode === 'legacy') {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = makeServer();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      return await run(client);
    } finally {
      await client.close();
    }
  }

  const handler = createMcpHandler(makeServer, { responseMode: 'json', logger: {} });
  const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1/mcp'), {
    fetch: (input, init) => handler.fetch(new Request(input, init)),
  });
  await client.connect(transport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await handler.close();
  }
}

describe('structured MCP results', () => {
  it('covers the 27 canonical tools exactly once', () => {
    const names = outputCases.map((fixture) => fixture.name);
    expect(names).toHaveLength(27);
    expect(new Set(names).size).toBe(27);
    expect([...names].sort()).toEqual([...TOOL_NAMES].sort());
  });

  it.each(['legacy', 'modern'] as const)(
    'advertises and returns all 27 validated schemas over the %s protocol',
    async (mode) => {
      const clientFake = fakeClientFor(outputCases);
      const validator = new AjvJsonSchemaValidator();
      await withProtocolClient(mode, clientFake, async (client) => {
        expect(client.getProtocolEra()).toBe(mode);
        expect(client.getNegotiatedProtocolVersion()).toBe(
          mode === 'legacy' ? '2025-11-25' : '2026-07-28',
        );
        const advertised = new Map(
          (await client.listTools()).tools.map((tool) => [tool.name, tool]),
        );
        expect([...advertised.keys()]).toEqual(TOOL_NAMES);

        for (const fixture of outputCases) {
          const tool = advertised.get(fixture.name);
          const outputSchema = tool?.outputSchema;
          const expectedValue = fixture.expected ?? fixture.value;
          if (!outputSchema) throw new Error(`Missing output schema: ${fixture.name}`);
          const result = await client.callTool({ name: fixture.name, arguments: fixture.args });
          expect(result.isError, fixture.name).not.toBe(true);
          expect(textOf(result), fixture.name).toBe(JSON.stringify(expectedValue, null, 2));

          const projected =
            mode === 'legacy' && Array.isArray(expectedValue)
              ? { result: expectedValue }
              : expectedValue;
          expect(result.structuredContent, fixture.name).toEqual(projected);
          const validation = validator.getValidator(outputSchema)(result.structuredContent);
          expect(validation.valid, `${fixture.name}: ${validation.errorMessage ?? ''}`).toBe(true);
        }
      });
    },
    30_000,
  );

  it.each(['legacy', 'modern'] as const)(
    'validates both contact_create response variants over the %s client boundary',
    async (mode) => {
      const created = {
        id: 12,
        contact: 'fresh@example.test',
        creation_date: 'today',
        creation_timestamp: 8,
        last_email_sent_date: null,
        last_email_sent_timestamp: null,
        reverse_alias: 'fresh-reply@example.test',
        reverse_alias_address: 'fresh-reply@example.test',
        existed: false,
      };
      const fake = fakeClientFor(outputCases);
      fake['createContact'] = () => Promise.resolve(created);
      const validator = new AjvJsonSchemaValidator();
      await withProtocolClient(mode, fake, async (client) => {
        const tool = (await client.listTools()).tools.find(
          (item) => item.name === 'contact_create',
        );
        if (!tool?.outputSchema) throw new Error('Missing contact_create output schema');
        const result = await client.callTool({
          name: 'contact_create',
          arguments: { alias_id: 7, contact: created.contact },
        });
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent).toEqual(created);
        expect(textOf(result)).toBe(JSON.stringify(created, null, 2));
        const validation = validator.getValidator(tool.outputSchema)(result.structuredContent);
        expect(validation.valid, validation.errorMessage).toBe(true);
      });
    },
    30_000,
  );

  it.each(['legacy', 'modern'] as const)(
    'keeps validation, API and confirmation failures separate from structured success in %s mode',
    async (mode) => {
      const apiSecret = 'synthetic-api-error-key';
      const headerSecret = 'synthetic-api-error-header';
      const fake = fakeClientFor(outputCases);
      const apiClient = new SimpleLoginClient({
        apiUrl: 'https://sl.example.test',
        apiKey: apiSecret,
        timeoutMs: 1000,
        fetch: () =>
          Promise.resolve(
            Response.json(
              {
                error: `Authorization: Bearer ${headerSecret}; SL_API_KEY=${apiSecret}`,
              },
              { status: 401 },
            ),
          ),
      });
      fake['getStats'] = (signal?: AbortSignal) => {
        return apiClient.getStats(signal);
      };
      let deleteCalls = 0;
      fake['deleteAlias'] = () => {
        deleteCalls += 1;
        return Promise.resolve({ deleted: true });
      };
      const stderrWrite = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        await withProtocolClient(mode, fake, async (client) => {
          const apiError = await client.callTool({ name: 'account_get_stats', arguments: {} });
          expect(apiError.isError).toBe(true);
          expect(apiError.structuredContent).toBeUndefined();
          expect(textOf(apiError)).toContain('SimpleLogin API error (HTTP 401) on /api/stats');
          expect(textOf(apiError)).not.toContain(headerSecret);
          expect(textOf(apiError)).not.toContain(apiSecret);

          const malformedClient = new SimpleLoginClient({
            apiUrl: 'https://sl.example.test',
            apiKey: 'synthetic-malformed-api-key',
            timeoutMs: 1000,
            fetch: () =>
              Promise.resolve(Response.json({ nb_alias: 'malformed-upstream-sentinel' })),
          });
          fake['getStats'] = (signal?: AbortSignal) => malformedClient.getStats(signal);
          const malformedResponse = await client.callTool({
            name: 'account_get_stats',
            arguments: {},
          });
          expect(malformedResponse.isError).toBe(true);
          expect(malformedResponse.structuredContent).toBeUndefined();
          expect(textOf(malformedResponse)).toMatch(/^Response validation failed:/);
          expect(textOf(malformedResponse)).not.toContain('malformed-upstream-sentinel');

          fake['getStats'] = () => Promise.resolve({ nb_alias: 'wrong-type' });
          const invalidOutput = await client.callTool({ name: 'account_get_stats', arguments: {} });
          expect(invalidOutput.isError).toBe(true);
          expect(invalidOutput.structuredContent).toBeUndefined();
          expect(textOf(invalidOutput)).toMatch(/^Response validation failed:/);
          expect(textOf(invalidOutput)).not.toContain('wrong-type');

          fake['getStats'] = () => Promise.resolve({ nb_alias: 0, nb_block: 1, nb_forward: 2 });
          const missingField = await client.callTool({ name: 'account_get_stats', arguments: {} });
          expect(missingField.isError).toBe(true);
          expect(missingField.structuredContent).toBeUndefined();
          expect(textOf(missingField)).toContain('nb_reply');

          const unconfirmed = await client.callTool({
            name: 'alias_delete',
            arguments: { alias_id: 7 },
          });
          expect(unconfirmed.isError).toBe(true);
          expect(unconfirmed.structuredContent).toBeUndefined();
          expect(deleteCalls).toBe(0);
        });
        const logged = stderrWrite.mock.calls.map((call) => String(call[0])).join('\n');
        expect(logged).not.toContain(headerSecret);
        expect(logged).not.toContain(apiSecret);
      } finally {
        stderrWrite.mockRestore();
      }
    },
    30_000,
  );

  it('keeps text in the natural JSON shape after legacy primitive projection', async () => {
    const values: readonly { value: unknown; schema: Record<string, unknown> }[] = [
      { value: null, schema: { type: 'null' } },
      { value: false, schema: { type: 'boolean' } },
      { value: 0, schema: { type: 'integer' } },
      { value: '', schema: { type: 'string' } },
      { value: 'ordinary text', schema: { type: 'string' } },
      { value: [], schema: { type: 'array', items: { type: 'string' } } },
      { value: [1, 2], schema: { type: 'array', items: { type: 'integer' } } },
      { value: { ok: true }, schema: { type: 'object', properties: { ok: { type: 'boolean' } } } },
    ];
    const projected: CallToolResult[] = [];
    const fake = fakeClientFor(outputCases);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = buildServer(fake as unknown as SimpleLoginClient);
    server.server.use('tools/list', async (request, context, next) => {
      for (const item of values) {
        projected.push(
          server.server.projectCallToolResult(
            {
              content: [{ type: 'text', text: JSON.stringify(item.value, null, 2) }],
              structuredContent: item.value,
            },
            item.schema,
          ),
        );
      }
      return next(request, context);
    });
    const client = new Client(
      { name: 'primitive-projection-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'legacy' } },
    );
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      await client.listTools();
      expect(projected).toHaveLength(values.length);
      for (const [index, item] of values.entries()) {
        const result = projected[index]!;
        const expected =
          item.value !== null && typeof item.value === 'object' && !Array.isArray(item.value)
            ? item.value
            : { result: item.value };
        expect(result.structuredContent).toEqual(expected);
        expect(textOf(result)).toBe(JSON.stringify(item.value, null, 2));
      }
    } finally {
      await client.close();
    }
  });
});
