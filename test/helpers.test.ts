/**
 * Tool result wrapping, output validation, and safe handling of failures.
 */
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { jsonResult, errorResult, runTool } from '../src/tools/helpers.js';
import { SimpleLoginAPIError } from '../src/client/simplelogin.js';
import { redactSecrets } from '../src/logger.js';

function textOf(result: { content?: CallToolResult['content'] }): string {
  const first = result.content?.[0];
  return first?.type === 'text' ? first.text : '';
}

describe('jsonResult', () => {
  it('wraps data as pretty-printed JSON text content without an error flag', () => {
    const data = { a: 1, b: [2, 3] };
    const result = jsonResult(z.object({ a: z.number(), b: z.array(z.number()) }), data);
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe(JSON.stringify({ a: 1, b: [2, 3] }, null, 2));
    expect(result.structuredContent).toEqual(data);
  });

  it.each([
    { schema: z.boolean(), value: false },
    { schema: z.number(), value: 0 },
    { schema: z.string(), value: '' },
    { schema: z.null(), value: null },
    { schema: z.array(z.string()), value: [] },
  ])('preserves JSON-valid falsy and empty value $value', ({ schema, value }) => {
    const result = jsonResult(schema, value);
    expect(result.structuredContent).toEqual(value);
    expect(textOf(result)).toBe(JSON.stringify(value, null, 2));
  });
});

describe('errorResult', () => {
  it('formats a SimpleLoginAPIError with HTTP status and endpoint', () => {
    const result = errorResult(new SimpleLoginAPIError(404, '/api/aliases/1', 'Not found'));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toBe('SimpleLogin API error (HTTP 404) on /api/aliases/1: Not found');
  });

  it('labels a status-0 error as "no response"', () => {
    const result = errorResult(new SimpleLoginAPIError(0, '/api/x', 'Request timed out after 5ms'));
    expect(textOf(result)).toBe(
      'SimpleLogin API error (no response) on /api/x: Request timed out after 5ms',
    );
  });

  it('redacts credential-shaped values from MCP tool errors', () => {
    const result = errorResult(
      new SimpleLoginAPIError(
        401,
        '/api/user_info',
        'Authentication: sl-secret Authorization: Bearer mcp-secret SL_API_KEY=sl-secret MCP_AUTH_TOKEN=mcp-secret',
      ),
    );
    const text = textOf(result);

    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain('sl-secret');
    expect(text).not.toContain('mcp-secret');
  });

  it('summarizes the issues of a ZodError', () => {
    const parsed = z.object({ email: z.string() }).safeParse({});
    expect(parsed.success).toBe(false);
    const result = errorResult(parsed.success ? new Error('unexpected') : parsed.error);
    expect(textOf(result)).toMatch(/^Response validation failed: email:/);
  });

  it('does not expose details from an unexpected Error', () => {
    expect(textOf(errorResult(new Error('private stack detail')))).toBe(
      'Tool execution failed. No further details are available.',
    );
  });

  it('does not expose details from an unexpected non-Error throwable', () => {
    expect(textOf(errorResult('private throw detail'))).toBe(
      'Tool execution failed. No further details are available.',
    );
  });
});

describe('secret string redaction', () => {
  it.each([
    [
      'Authentication: fakeHeaderSecret123 then more words',
      'Authentication: [REDACTED] then more words',
    ],
    ['Authorization: fakeHeaderSecret123\nmore', 'Authorization: [REDACTED]\nmore'],
    [
      'Authorization: Bearer bearerSecret Authentication: authSecret',
      'Authorization: Bearer [REDACTED] Authentication: [REDACTED]',
    ],
    ['Authorization: Basic basicSecret and prose', 'Authorization: Basic [REDACTED] and prose'],
  ])('redacts header values without hiding adjacent text', (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });
});

describe('runTool', () => {
  it('returns a json result when the action resolves', async () => {
    const result = await runTool(z.object({ ok: z.number() }), () => Promise.resolve({ ok: 1 }));
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe(JSON.stringify({ ok: 1 }, null, 2));
    expect(result.structuredContent).toEqual({ ok: 1 });
  });

  it('returns an error result instead of throwing when the action rejects', async () => {
    const result = await runTool(z.object({ ok: z.boolean() }), () =>
      Promise.reject(new Error('nope')),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(textOf(result)).toBe('Tool execution failed. No further details are available.');
  });

  it('returns a safe schema failure when the public value has a wrong type or missing field', async () => {
    const result = await runTool(z.object({ ok: z.boolean(), count: z.number() }), () =>
      Promise.resolve({ ok: 'yes' }),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(textOf(result)).toMatch(/^Response validation failed:/);
    expect(textOf(result)).not.toContain('yes');
  });
});
