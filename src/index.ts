#!/usr/bin/env node
/**
 * @module index
 * Entry point: load config, construct the SimpleLogin client, then start either the
 * stdio transport (local desktop clients) or a stateless Streamable HTTP server
 * (self-hosted). Wires SIGTERM/SIGINT for clean shutdown of whichever is running.
 */
import { timingSafeEqual } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import {
  createMcpHandler,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  isJsonContentType,
  isLegacyRequest,
  PARSE_ERROR,
  readRequestBody,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ConfigurationError, loadConfig, type AppConfig } from './config.js';
import { SimpleLoginClient } from './client/simplelogin.js';
import { buildServer, SERVER_INFO } from './server.js';
import { logger } from './logger.js';
import { isAllowedHost, isAllowedOrigin, isLoopbackHost } from './security.js';

const SDK_LOGGER = {};

function main(): void {
  try {
    const config = loadConfig();
    const client = new SimpleLoginClient({
      apiUrl: config.apiUrl,
      apiKey: config.apiKey,
      timeoutMs: config.requestTimeoutMs,
      additionalRedactionSecrets: config.mcpAuthToken ? [config.mcpAuthToken] : [],
    });

    if (config.transport === 'stdio') {
      startStdio(config, client);
    } else {
      startHttp(config, client);
    }
  } catch (error) {
    handleStartupError(error);
  }
}

function logReady(config: AppConfig): void {
  const tools = [...config.selectedTools].sort();
  logger.event(tools.length ? 'info' : 'warn', 'server_ready', {
    server: SERVER_INFO.name,
    version: SERVER_INFO.version,
    transport: config.transport,
    tool_count: tools.length,
    tools,
  });
}

/** Local transport for Claude Desktop / Claude Code: one server over stdio. */
function startStdio(config: AppConfig, client: SimpleLoginClient): void {
  const handle = serveStdio(() => buildServer(client, config.selectedTools), {
    onerror: () => logger.error('MCP stdio transport failed'),
  });
  logReady(config);

  const shutdown = (signal: string): void => {
    logger.info('received shutdown signal', { signal, transport: 'stdio' });
    void handle.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

/** Stateless Streamable HTTP transport: a fresh server+transport per POST /mcp. */
function startHttp(config: AppConfig, client: SimpleLoginClient): void {
  const createServer = () => buildServer(client, config.selectedTools);
  const modernHandler = createMcpHandler(createServer, {
    legacy: 'reject',
    responseMode: 'json',
    maxRequestBodySize: DEFAULT_MAX_REQUEST_BODY_SIZE,
    logger: SDK_LOGGER,
    onerror: () => logger.warn('MCP request rejected by SDK'),
  });
  const activeLegacyRequests = new Set<() => void>();
  const app = new Hono();

  app.get('/health', (c) => c.json({ status: 'ok', version: SERVER_INFO.version }));

  app.get('/mcp', (c) => c.text('Method Not Allowed', 405, { Allow: 'POST' }));

  app.post('/mcp', async (c) => {
    const request = c.req.raw;
    if (!isAllowedHost(c.req.header('host'), config.host, config.allowedHosts)) {
      return c.json({ error: 'Forbidden host' }, 403);
    }

    // Reject cross-origin browser requests (DNS-rebinding / CSRF defense). Non-browser
    // MCP clients send no Origin header and are unaffected; only a present, disallowed
    // Origin is blocked.
    const origin = c.req.header('origin');
    if (origin !== undefined && !isAllowedOrigin(origin, config.allowedOrigins)) {
      return c.json({ error: 'Forbidden origin' }, 403);
    }

    if (config.mcpAuthToken && !isAuthorized(c.req.header('authorization'), config.mcpAuthToken)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    if (!isJsonContentType(request.headers.get('content-type'))) {
      return c.json({ error: 'Unsupported media type' }, 415);
    }

    let parsedBody: unknown;
    try {
      const body = await readRequestBody(request, DEFAULT_MAX_REQUEST_BODY_SIZE);
      if (body.tooLarge) return c.json({ error: 'Request body too large' }, 413);
      parsedBody = JSON.parse(body.text) as unknown;
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: PARSE_ERROR, message: 'Parse error' } },
        400,
      );
    }

    let isLegacy: boolean;
    try {
      isLegacy = await isLegacyRequest(request, parsedBody, {
        maxRequestBodySize: DEFAULT_MAX_REQUEST_BODY_SIZE,
      });
    } catch {
      if (request.signal.aborted) return new Response(null, { status: 204 });
      return c.json({ error: 'Invalid MCP request' }, 400);
    }

    if (isLegacy) {
      // The SDK's default stateless legacy fallback uses SSE, so serve 2025-era JSON through its JSON-enabled transport.
      return handleLegacyRequest(request, createServer, activeLegacyRequests, parsedBody);
    }

    return modernHandler.fetch(request, { parsedBody });
  });

  const httpServer = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
    logReady(config);
    if (!config.mcpAuthToken) {
      if (isLoopbackHost(config.host)) {
        logger.info('MCP_AUTH_TOKEN not set; POST /mcp is unauthenticated but bound to loopback.');
      } else {
        logger.warn(
          'MCP_AUTH_TOKEN not set on a non-loopback bind; POST /mcp is unauthenticated. ' +
            'Confirm exposure is restricted at another layer (loopback publish, proxy, firewall).',
        );
      }
    }
  });

  const shutdown = (signal: string): void => {
    logger.info('received shutdown signal', { signal, transport: 'http' });
    for (const cancel of activeLegacyRequests) cancel();
    void modernHandler.close().finally(() => httpServer.close(() => process.exit(0)));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

async function handleLegacyRequest(
  request: Request,
  createServer: () => ReturnType<typeof buildServer>,
  activeRequests: Set<() => void>,
  parsedBody: unknown,
): Promise<Response> {
  const server = createServer();
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  let resolveDisconnected!: (value: null) => void;
  const disconnected = new Promise<null>((resolve) => {
    resolveDisconnected = resolve;
  });
  const cancel = () => resolveDisconnected(null);
  const onAbort = () => cancel();
  activeRequests.add(cancel);
  if (request.signal.aborted) cancel();
  else request.signal.addEventListener('abort', onAbort, { once: true });

  try {
    if (request.signal.aborted) return new Response(null, { status: 204 });
    await server.connect(transport);
    if (request.signal.aborted) return new Response(null, { status: 204 });
    // JSON-mode handleRequest can stay pending after a disconnect, so race it to release the Hono handler.
    const response = await Promise.race([
      transport.handleRequest(request, { parsedBody }),
      disconnected,
    ]);
    return response ?? new Response(null, { status: 204 });
  } catch {
    if (request.signal.aborted) return new Response(null, { status: 204 });
    logger.error('MCP legacy transport failed');
    return new Response('Internal Server Error', { status: 500 });
  } finally {
    request.signal.removeEventListener('abort', onAbort);
    activeRequests.delete(cancel);
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

/** Constant-time check of an `Authorization: Bearer <token>` header. */
function isAuthorized(header: string | undefined, expectedToken: string): boolean {
  const prefix = 'Bearer ';
  if (!header?.startsWith(prefix)) return false;
  const provided = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(expectedToken);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function handleStartupError(error: unknown): void {
  if (error instanceof ConfigurationError) {
    logger.event('error', 'configuration_error', { issues: error.issues });
    // No transport has started. Let Node drain even a large diagnostic to stderr.
    process.exitCode = 1;
    return;
  }
  logger.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

main();
