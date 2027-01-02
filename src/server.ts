/**
 * @module server
 * Builds a fully-wired McpServer with the selected SimpleLogin tools available. Pure
 * factory: callers own the transport and lifecycle. For stateless HTTP a fresh
 * server is built per request, so this stays cheap and side-effect free.
 */
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { SimpleLoginClient } from './client/simplelogin.js';
import { TOOL_NAMES } from './tools/catalog.js';
import { registerAllTools } from './tools/index.js';
import { VERSION } from './version.js';

const allTools: ReadonlySet<string> = new Set(TOOL_NAMES);
export const SERVER_INFO = { name: 'simplelogin-mcp', version: VERSION };

/** Construct an McpServer bound to the given SimpleLogin client. */
export function buildServer(
  client: SimpleLoginClient,
  selectedTools: ReadonlySet<string> = allTools,
): McpServer {
  const server = new McpServer(SERVER_INFO, {
    capabilities: { tools: {} },
    cacheHints: { 'tools/list': { ttlMs: 0, cacheScope: 'private' } },
  });
  registerAllTools(server, client, selectedTools);
  server.server.use('tools/call', async (request, ctx, next) => {
    const params = request.params;
    if (params !== undefined && params !== null && typeof params === 'object') {
      const name = (params as Record<string, unknown>)['name'];
      if (typeof name === 'string' && (!allTools.has(name) || !selectedTools.has(name))) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Tool not found');
      }
    }
    return next(request, ctx);
  });
  return server;
}
