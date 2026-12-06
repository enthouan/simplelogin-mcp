/**
 * @module server
 * Builds a fully-wired McpServer with the selected SimpleLogin tools available. Pure
 * factory: callers own the transport and lifecycle. For stateless HTTP a fresh
 * server is built per request, so this stays cheap and side-effect free.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  type CallToolRequest,
} from '@modelcontextprotocol/sdk/types.js';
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
  const server = new McpServer(SERVER_INFO);
  // SDK v1 installs its tools/call handler on first registration and catches lookup
  // failures inside it. Guard the validated request outside that catch so the SDK
  // sends a protocol error and still handles argument validation and tool execution.
  const setHandler = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handler) => {
    if (!Object.is(schema, CallToolRequestSchema)) return setHandler(schema, handler);
    setHandler(schema, (request, extra) => {
      if (!selectedTools.has((request as CallToolRequest).params.name)) {
        throw Object.assign(new Error('Tool not found'), { code: ErrorCode.InvalidParams });
      }
      return handler(request, extra);
    });
  };
  registerAllTools(server, client, selectedTools);
  server.server.setRequestHandler = setHandler;
  return server;
}
