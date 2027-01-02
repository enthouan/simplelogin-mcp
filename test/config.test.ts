/**
 * Config parsing: defaults, coercion, required fields, and the readable
 * multi-line error surfaced on invalid environments.
 */
import { describe, it, expect } from 'vitest';
import { ConfigurationError, loadConfig } from '../src/config.js';
import { TOOL_NAMES } from '../src/tools/catalog.js';

function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return overrides;
}

describe('loadConfig', () => {
  it('applies defaults when only the API key is provided', () => {
    expect(loadConfig(env({ SL_API_KEY: 'key-123' }))).toEqual({
      transport: 'http',
      host: '127.0.0.1',
      port: 3000,
      apiUrl: 'https://app.simplelogin.io',
      apiKey: 'key-123',
      mcpAuthToken: undefined,
      allowedOrigins: [],
      allowedHosts: [],
      allowUnauthenticatedExposure: false,
      requestTimeoutMs: 15000,
      selectedTools: new Set(TOOL_NAMES),
    });
  });

  it('reads and coerces every overridable field', () => {
    expect(
      loadConfig(
        env({
          SL_API_KEY: 'key-123',
          TRANSPORT: 'stdio',
          HOST: '0.0.0.0',
          PORT: '8080',
          SL_API_URL: 'https://sl.example.com',
          MCP_AUTH_TOKEN: 'tok',
          MCP_ALLOWED_ORIGINS: 'https://a.example.com, https://b.example.com',
          MCP_ALLOWED_HOSTS: 'proxy.example.com, [2001:db8::1]',
          ALLOW_UNAUTHENTICATED_EXPOSURE: 'true',
          SL_REQUEST_TIMEOUT_MS: '5000',
          SIMPLELOGIN_ENABLED_TOOLS: 'alias_get,alias_list',
          SIMPLELOGIN_DISABLED_TOOLS: 'alias_get',
        }),
      ),
    ).toEqual({
      transport: 'stdio',
      host: '0.0.0.0',
      port: 8080,
      apiUrl: 'https://sl.example.com',
      apiKey: 'key-123',
      mcpAuthToken: 'tok',
      allowedOrigins: ['https://a.example.com', 'https://b.example.com'],
      allowedHosts: ['proxy.example.com', '2001:db8::1'],
      allowUnauthenticatedExposure: true,
      requestTimeoutMs: 5000,
      selectedTools: new Set(['alias_list']),
    });
  });

  describe('tool selection', () => {
    function select(overrides: NodeJS.ProcessEnv) {
      return [...loadConfig({ SL_API_KEY: 'synthetic-key', ...overrides }).selectedTools];
    }

    it('preserves canonical order, trims names, and deduplicates both lists', () => {
      expect(select({})).toEqual(TOOL_NAMES);
      expect(
        select({
          SIMPLELOGIN_ENABLED_TOOLS: ' alias_activity_list,alias_get , alias_list,alias_get',
          SIMPLELOGIN_DISABLED_TOOLS: 'account_get_info, alias_activity_list,alias_activity_list ',
        }),
      ).toEqual(['alias_list', 'alias_get']);
    });

    it.each(['SIMPLELOGIN_ENABLED_TOOLS', 'SIMPLELOGIN_DISABLED_TOOLS'])(
      'validates every element of %s',
      (setting) => {
        for (const [value, position] of [
          ['', 1],
          ['  ', 1],
          [',alias_get', 1],
          ['alias_get,', 2],
          ['alias_get, ,alias_list', 2],
          ['alias_get,,alias_list', 2],
        ] as const) {
          expect(() => select({ [setting]: value })).toThrow(
            expect.objectContaining({
              message: expect.stringContaining(
                `${setting}: empty tool name at position ${position}`,
              ) as unknown,
              issues: [{ setting, reason: 'blank', position }],
            }),
          );
        }
        for (const name of ['Alias_get', 'alias_*', '*', 'aliases', 'missing_tool']) {
          expect(() => select({ [setting]: name })).toThrow(
            expect.objectContaining({
              message: expect.stringContaining(`${setting}: unknown tool at position 1`) as unknown,
              issues: [{ setting, reason: 'unknown', position: 1 }],
            }),
          );
        }
      },
    );

    it('reports invalid names across both lists, including exclusions outside the allowlist', () => {
      expect(() =>
        select({
          SIMPLELOGIN_ENABLED_TOOLS: 'bad_first,alias_get,bad_last',
          SIMPLELOGIN_DISABLED_TOOLS: 'also_unknown',
        }),
      ).toThrow(
        expect.objectContaining({
          issues: [
            { setting: 'SIMPLELOGIN_ENABLED_TOOLS', reason: 'unknown', position: 1 },
            { setting: 'SIMPLELOGIN_ENABLED_TOOLS', reason: 'unknown', position: 3 },
            { setting: 'SIMPLELOGIN_DISABLED_TOOLS', reason: 'unknown', position: 1 },
          ],
        }),
      );
    });

    it('keeps credentials out of invalid-name diagnostics', () => {
      try {
        select({
          SL_API_KEY: ' synthetic-key ',
          SIMPLELOGIN_DISABLED_TOOLS: ' synthetic-key ,first-part,second-part',
          MCP_AUTH_TOKEN: 'first-part,second-part',
        });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        expect(String(error)).not.toMatch(/synthetic-key|first-part|second-part/);
        expect(JSON.stringify(error)).not.toMatch(/synthetic-key|first-part|second-part/);
        return;
      }
      expect.fail('Expected invalid tool names to fail configuration');
    });

    it('accepts an empty effective catalog from valid exclusions', () => {
      expect(select({ SIMPLELOGIN_DISABLED_TOOLS: TOOL_NAMES.join(',') })).toEqual([]);
      expect(
        select({
          SIMPLELOGIN_ENABLED_TOOLS: 'alias_list',
          SIMPLELOGIN_DISABLED_TOOLS: 'alias_list,account_get_info',
        }),
      ).toEqual([]);
    });
  });

  it('treats blank optional env-file values as unset', () => {
    const config = loadConfig(
      env({ SL_API_KEY: 'k', MCP_AUTH_TOKEN: '', MCP_ALLOWED_ORIGINS: '' }),
    );

    expect(config.mcpAuthToken).toBeUndefined();
    expect(config.allowedOrigins).toEqual([]);
  });

  describe('HTTP exposure guard', () => {
    it.each([
      ['an absent', {}],
      ['a blank', { MCP_AUTH_TOKEN: '' }],
    ] as const)('refuses a non-loopback bind with %s auth token', (_label, auth) => {
      expect(() => loadConfig(env({ SL_API_KEY: 'k', HOST: '0.0.0.0', ...auth }))).toThrowError(
        expect.objectContaining({
          message: expect.stringContaining(
            'MCP_AUTH_TOKEN: A non-loopback HTTP bind requires authentication',
          ) as unknown,
          issues: [
            {
              setting: 'MCP_AUTH_TOKEN',
              reason: 'invalid',
              message: expect.stringContaining(
                'Set MCP_AUTH_TOKEN, bind HOST to loopback',
              ) as unknown,
            },
          ],
        }),
      );
    });

    it('allows a non-loopback bind when a token is set', () => {
      expect(
        loadConfig(env({ SL_API_KEY: 'k', HOST: '0.0.0.0', MCP_AUTH_TOKEN: 'tok' })).host,
      ).toBe('0.0.0.0');
    });

    it('allows a non-loopback bind when exposure is explicitly acknowledged', () => {
      const config = loadConfig(
        env({ SL_API_KEY: 'k', HOST: '0.0.0.0', ALLOW_UNAUTHENTICATED_EXPOSURE: '1' }),
      );
      expect(config.host).toBe('0.0.0.0');
      expect(config.allowUnauthenticatedExposure).toBe(true);
    });

    it('does not apply the guard in stdio mode', () => {
      expect(loadConfig(env({ SL_API_KEY: 'k', TRANSPORT: 'stdio', HOST: '0.0.0.0' })).host).toBe(
        '0.0.0.0',
      );
    });

    it('allows the loopback default with no token', () => {
      expect(loadConfig(env({ SL_API_KEY: 'k' })).host).toBe('127.0.0.1');
    });

    it('normalizes bracketed IPv6 bind addresses before they reach the listener', () => {
      expect(loadConfig(env({ SL_API_KEY: 'k', HOST: '[::1]' })).host).toBe('::1');
    });

    it('rejects malformed bracketed IPv6 bind addresses without echoing the value', () => {
      expect(() => loadConfig(env({ SL_API_KEY: 'k', HOST: '[localhost]' }))).toThrowError(
        /HOST: set HOST to a hostname or IP address/,
      );
    });
  });

  it('rejects an invalid boolean for ALLOW_UNAUTHENTICATED_EXPOSURE', () => {
    expect(() =>
      loadConfig(env({ SL_API_KEY: 'k', ALLOW_UNAUTHENTICATED_EXPOSURE: 'yes' })),
    ).toThrowError(/ALLOW_UNAUTHENTICATED_EXPOSURE/);
  });

  it.each([
    ['absent', {}, 'missing'],
    ['empty', { SL_API_KEY: '' }, 'invalid'],
  ] as const)(
    'gives safe guidance and a stable code for an %s SL_API_KEY',
    (_label, settings, reason) => {
      expect(() => loadConfig(env(settings))).toThrowError(
        expect.objectContaining({
          message: expect.stringMatching(
            /Invalid configuration:[\s\S]*SL_API_KEY[\s\S]*non-empty SimpleLogin API key/,
          ) as unknown,
          issues: [
            {
              setting: 'SL_API_KEY',
              reason,
              message: expect.stringContaining('non-empty SimpleLogin API key') as unknown,
            },
          ],
        }),
      );
    },
  );

  it('rejects an out-of-range port', () => {
    expect(() => loadConfig(env({ SL_API_KEY: 'k', PORT: '0' }))).toThrowError(/PORT/);
  });

  it('rejects wildcard, scoped, or malformed entries in the Host allowlist with positions', () => {
    expect(() =>
      loadConfig(env({ SL_API_KEY: 'k', MCP_ALLOWED_HOSTS: 'proxy.example.test,0.0.0.0,::1%1' })),
    ).toThrowError(/MCP_ALLOWED_HOSTS: invalid host name at position 2[\s\S]*position 3/);
  });

  it('rejects a request timeout above the AbortSignal timeout range', () => {
    expect(() =>
      loadConfig(env({ SL_API_KEY: 'k', SL_REQUEST_TIMEOUT_MS: '5000000000' })),
    ).toThrowError(/SL_REQUEST_TIMEOUT_MS[\s\S]*2147483647/);
  });

  it('rejects an unknown transport', () => {
    expect(() => loadConfig(env({ SL_API_KEY: 'k', TRANSPORT: 'carrier-pigeon' }))).toThrowError(
      /TRANSPORT[\s\S]*stdio[\s\S]*http/,
    );
  });

  it('rejects a non-URL API base', () => {
    expect(() => loadConfig(env({ SL_API_KEY: 'k', SL_API_URL: 'not-a-url' }))).toThrowError(
      /SL_API_URL/,
    );
  });

  it('treats a trailing-dot localhost bind as exposed and requires authentication', () => {
    expect(() => loadConfig(env({ SL_API_KEY: 'k', HOST: 'localhost.' }))).toThrowError(
      /non-loopback HTTP bind requires authentication/,
    );
  });

  it('rejects a non-http API base', () => {
    expect(() =>
      loadConfig(env({ SL_API_KEY: 'k', SL_API_URL: 'ftp://sl.example.com' })),
    ).toThrowError(/SL_API_URL[\s\S]*http\(s\)/);
  });

  it('does not echo invalid environment values in configuration errors', () => {
    const privateValue = 'unrelated-private-value';
    try {
      loadConfig(
        env({
          SL_API_KEY: 'k',
          TRANSPORT: privateValue,
          PORT: privateValue,
          SL_API_URL: privateValue,
        }),
      );
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect(String(error)).toContain('TRANSPORT');
      expect(String(error)).not.toContain(privateValue);
      expect(JSON.stringify(error)).not.toContain(privateValue);
      return;
    }
    expect.fail('Expected invalid environment values to fail configuration');
  });

  it('lists every offending field in a single error', () => {
    let message = '';
    try {
      loadConfig(env({ PORT: '70000', SL_API_URL: 'nope' }));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/SL_API_KEY/);
    expect(message).toMatch(/PORT/);
    expect(message).toMatch(/SL_API_URL/);
  });
});
