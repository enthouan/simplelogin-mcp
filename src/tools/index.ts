/**
 * @module tools/index
 * Registers every tool group on an McpServer. Adding a new group is one import and
 * one call here.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import type { SimpleLoginClient } from '../client/simplelogin.js';
import { registerAliasTools } from './aliases.js';
import { registerContactTools } from './contacts.js';
import { registerMailboxTools } from './mailboxes.js';
import { registerCustomDomainTools } from './domains.js';
import { registerAccountTools } from './account.js';

export type ToolRegistrar = Pick<McpServer, 'registerTool'>;

/** Without an instance selection, metadata capture and SDK callers get the full catalog. */
export function registerAllTools(
  server: ToolRegistrar,
  client: SimpleLoginClient,
  selectedTools?: ReadonlySet<string>,
): void {
  const registrar: ToolRegistrar = {
    registerTool(
      name: Parameters<ToolRegistrar['registerTool']>[0],
      options: Parameters<ToolRegistrar['registerTool']>[1],
      callback: Parameters<ToolRegistrar['registerTool']>[2],
    ) {
      const tool = server.registerTool(name, options, callback);
      if (selectedTools && !selectedTools.has(name)) tool.disable();
      return tool;
    },
  };
  registerAliasTools(registrar, client);
  registerContactTools(registrar, client);
  registerMailboxTools(registrar, client);
  registerCustomDomainTools(registrar, client);
  registerAccountTools(registrar, client);
}
