/**
 * @module tools/domains
 * Custom-domain workflow tools: list domains, update the supported per-domain
 * settings, and inspect a domain's trash (deleted aliases). The SimpleLogin API
 * exposes no domain create/delete or DNS verification endpoints, so those
 * account-level operations stay in the web UI by design; the mutation here is
 * narrowly scoped to catch-all, prefix generation, display name, and mailboxes.
 */
import { z } from 'zod';
import type { ToolRegistrar } from './index.js';
import type { SimpleLoginClient } from '../client/simplelogin.js';
import {
  CustomDomainListResponseSchema,
  CustomDomainTrashListResultSchema,
  CustomDomainUpdateResponseSchema,
} from '../schemas/domain.js';
import {
  CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT,
  CUSTOM_DOMAIN_TRASH_MAX_LIMIT,
  toolAnnotations,
} from './catalog.js';
import { runTool } from './helpers.js';

export function registerCustomDomainTools(server: ToolRegistrar, client: SimpleLoginClient): void {
  server.registerTool(
    'custom_domain_list',
    {
      title: 'List custom domains',
      description:
        "Inspect the account's custom domains. Returns { custom_domains: [...] } with domain " +
        'IDs, verification status, alias counts, catch-all and random-prefix settings, display ' +
        'names, and receiving mailboxes. Pass a domain id as custom_domain_id in ' +
        'custom_domain_update or custom_domain_trash_list. For random-alias domain choices, ' +
        'use alias_domains_list.',
      outputSchema: CustomDomainListResponseSchema,
      annotations: toolAnnotations('custom_domain_list'),
    },
    (ctx) =>
      runTool(CustomDomainListResponseSchema, () => client.listCustomDomains(ctx.mcpReq.signal)),
  );

  server.registerTool(
    'custom_domain_update',
    {
      title: 'Update custom domain',
      description:
        'Update a custom domain. Provide at least one change: catch_all toggles whether mail ' +
        'to any unknown address on the domain auto-creates an alias; random_prefix_generation ' +
        'toggles random prefixes for on-the-fly aliases; name sets the display name used as the ' +
        'From name on the domain (null clears it); mailbox_ids replaces the full set of ' +
        "mailboxes receiving the domain's mail (1 to 20 ids from mailbox_list). Only the " +
        'provided fields change, a call that changes nothing is rejected without contacting ' +
        'SimpleLogin, and the updated domain is returned. Disabling catch_all or replacing ' +
        'mailbox_ids can stop future delivery for affected domain addresses.',
      inputSchema: z.object({
        custom_domain_id: z.number().int().describe('Numeric id of the custom domain to update.'),
        catch_all: z
          .boolean()
          .optional()
          .describe(
            'Auto-create an alias when mail arrives for an unknown address on the domain; false disables that catch-all routing.',
          ),
        random_prefix_generation: z
          .boolean()
          .optional()
          .describe('Use a random prefix instead of the address when auto-creating aliases.'),
        name: z
          .string()
          .nullable()
          .optional()
          .describe("Display name used as the From name for the domain's aliases; null clears it."),
        mailbox_ids: z
          .array(z.number().int())
          .min(1)
          .max(20)
          .optional()
          .describe("Replace the full set of mailboxes that receive the domain's mail, by id."),
      }),
      outputSchema: CustomDomainUpdateResponseSchema,
      annotations: toolAnnotations('custom_domain_update'),
    },
    (args, ctx) =>
      runTool(CustomDomainUpdateResponseSchema, () =>
        client.updateCustomDomain(
          args.custom_domain_id,
          {
            catchAll: args.catch_all,
            randomPrefixGeneration: args.random_prefix_generation,
            name: args.name,
            mailboxIds: args.mailbox_ids,
          },
          ctx.mcpReq.signal,
        ),
      ),
  );

  server.registerTool(
    'custom_domain_trash_list',
    {
      title: 'List custom domain trash',
      description:
        "List a custom domain's deleted aliases (its trash), each with the alias address and " +
        'a Unix deletion timestamp. Deleted addresses on a custom domain are remembered so ' +
        'they are not silently recreated by catch-all; use this to audit what was removed or ' +
        'to check whether an address is in the trash before reusing it. SimpleLogin exposes ' +
        'this endpoint without server-side pagination, so the MCP result is locally paged with ' +
        'page_id (starts at 0) and limit (defaults to ' +
        `${CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT}, max ${CUSTOM_DOMAIN_TRASH_MAX_LIMIT}).`,
      inputSchema: z.object({
        custom_domain_id: z
          .number()
          .int()
          .describe('Numeric id of the custom domain whose trash to list.'),
        page_id: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Zero-based page number; defaults to 0.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(CUSTOM_DOMAIN_TRASH_MAX_LIMIT)
          .optional()
          .describe(
            `Maximum deleted aliases to return; defaults to ${CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT}.`,
          ),
      }),
      outputSchema: CustomDomainTrashListResultSchema,
      annotations: toolAnnotations('custom_domain_trash_list'),
    },
    (args, ctx) =>
      runTool(CustomDomainTrashListResultSchema, async () => {
        const pageId = args.page_id ?? 0;
        const limit = args.limit ?? CUSTOM_DOMAIN_TRASH_DEFAULT_LIMIT;
        const trash = await client.getCustomDomainTrash(args.custom_domain_id, ctx.mcpReq.signal);
        const offset = pageId * limit;
        const aliases = trash.aliases.slice(offset, offset + limit);
        return {
          aliases,
          page_id: pageId,
          limit,
          returned: aliases.length,
          total: trash.aliases.length,
          more: offset + aliases.length < trash.aliases.length,
        };
      }),
  );
}
