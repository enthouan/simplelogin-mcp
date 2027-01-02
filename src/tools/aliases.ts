/**
 * @module tools/aliases
 * Alias workflow tools: list, get, create (random/custom), update, delete,
 * set-enabled, plus the supporting options/domains lookups needed to drive custom
 * creation.
 */
import { z } from 'zod';
import type { ToolRegistrar } from './index.js';
import type { SimpleLoginClient } from '../client/simplelogin.js';
import {
  AliasActivitiesResponseSchema,
  AliasDeleteResponseSchema,
  AliasListResponseSchema,
  AliasOptionsSchema,
  AliasSchema,
  AliasToggleResponseSchema,
  AliasUpdateResultSchema,
} from '../schemas/alias.js';
import { DomainListResponseSchema } from '../schemas/domain.js';
import { toolAnnotations } from './catalog.js';
import { runTool } from './helpers.js';

export function registerAliasTools(server: ToolRegistrar, client: SimpleLoginClient): void {
  server.registerTool(
    'alias_list',
    {
      title: 'List aliases',
      description:
        'Find SimpleLogin aliases by paging or searching email, note, or name. Optionally filter ' +
        'for enabled, disabled, or pinned aliases. Start at page_id 0 and increment it for more ' +
        'results, up to 20 per page. Returns { aliases: [...] }, with an empty array when the ' +
        'page has no matches. Use a numeric id as alias_id in alias_get, contact_list, ' +
        'alias_activity_list, or alias mutations.',
      inputSchema: z.object({
        page_id: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Zero-based page number; 20 aliases per page. Defaults to 0.'),
        filter: z
          .enum(['enabled', 'disabled', 'pinned'])
          .optional()
          .describe('Return only aliases in this state. Mutually exclusive.'),
        query: z.string().optional().describe('Free-text search over alias email, note, and name.'),
      }),
      outputSchema: AliasListResponseSchema,
      annotations: toolAnnotations('alias_list'),
    },
    (args, ctx) =>
      runTool(AliasListResponseSchema, () =>
        client.listAliases(
          { pageId: args.page_id ?? 0, filter: args.filter, query: args.query },
          ctx.mcpReq.signal,
        ),
      ),
  );

  server.registerTool(
    'alias_get',
    {
      title: 'Get alias',
      description:
        'Fetch one SimpleLogin alias when you already know its numeric alias_id. Returns the ' +
        'same alias object shape as the entries in alias_list. Use alias_list to find an alias ' +
        'by email, note, or name.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias to fetch.'),
      }),
      outputSchema: AliasSchema,
      annotations: toolAnnotations('alias_get'),
    },
    (args, ctx) => runTool(AliasSchema, () => client.getAlias(args.alias_id, ctx.mcpReq.signal)),
  );

  server.registerTool(
    'alias_activity_list',
    {
      title: 'List alias activity',
      description:
        'List the forward/reply/block activity history for a single SimpleLogin alias, 20 ' +
        'entries per page (most recent first). Each entry has an action (forward, reply, block, ' +
        'or bounced), the from/to addresses, a Unix timestamp, and the reverse-alias address for ' +
        'replies. Use page_id for pagination (starts at 0); the per-page cap keeps responses ' +
        'bounded, so page through rather than expecting the full history in one call.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias whose activity to list.'),
        page_id: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Zero-based page number; 20 entries per page. Defaults to 0.'),
      }),
      outputSchema: AliasActivitiesResponseSchema,
      annotations: toolAnnotations('alias_activity_list'),
    },
    (args, ctx) =>
      runTool(AliasActivitiesResponseSchema, () =>
        client.listAliasActivities(
          { aliasId: args.alias_id, pageId: args.page_id ?? 0 },
          ctx.mcpReq.signal,
        ),
      ),
  );

  server.registerTool(
    'alias_create_random',
    {
      title: 'Create random alias',
      description:
        'Ask SimpleLogin to generate an alias address. Choose mode "uuid" for a random-string ' +
        'style or "word" for a word-based style, or omit mode to use the account setting. ' +
        'You can supply a note and website hostname. Use alias_create_custom to choose a ' +
        'prefix and suffix. Returns an alias object with its email address and numeric id ' +
        'for follow-up calls such as alias_get.',
      inputSchema: z.object({
        mode: z
          .enum(['uuid', 'word'])
          .optional()
          .describe('Address style: "uuid" or "word". Defaults to the account setting.'),
        note: z.string().optional().describe('Optional note stored on the alias.'),
        hostname: z
          .string()
          .optional()
          .describe('Website hostname this alias is created for (context only).'),
      }),
      outputSchema: AliasSchema,
      annotations: toolAnnotations('alias_create_random'),
    },
    (args, ctx) =>
      runTool(AliasSchema, () =>
        client.createRandomAlias(
          { mode: args.mode, note: args.note, hostname: args.hostname },
          ctx.mcpReq.signal,
        ),
      ),
  );

  server.registerTool(
    'alias_create_custom',
    {
      title: 'Create custom alias',
      description:
        'Create an alias with a chosen alias_prefix and suffix. Pass the exact signed_suffix ' +
        'from alias_options_get, including for a custom domain, and mailbox_ids from mailbox_list. ' +
        'Check can_create before submitting. Creation can still fail if the suffix expires or ' +
        'the address is taken. Returns an alias object with its email address and numeric id ' +
        'for follow-up calls such as alias_get.',
      inputSchema: z.object({
        alias_prefix: z
          .string()
          .min(1)
          .describe('The local part chosen by the user (text before the suffix).'),
        signed_suffix: z
          .string()
          .min(1)
          .describe('A signed_suffix value returned verbatim by alias_options_get.'),
        mailbox_ids: z
          .array(z.number().int())
          .min(1)
          .describe('Ids of mailboxes that will own and receive mail for this alias.'),
        note: z.string().optional().describe('Optional note stored on the alias.'),
        name: z.string().optional().describe('Optional display name for the alias.'),
        hostname: z
          .string()
          .optional()
          .describe('Website hostname this alias is created for (context only).'),
      }),
      outputSchema: AliasSchema,
      annotations: toolAnnotations('alias_create_custom'),
    },
    (args, ctx) =>
      runTool(AliasSchema, () =>
        client.createCustomAlias(
          {
            aliasPrefix: args.alias_prefix,
            signedSuffix: args.signed_suffix,
            mailboxIds: args.mailbox_ids,
            note: args.note,
            name: args.name,
            hostname: args.hostname,
          },
          ctx.mcpReq.signal,
        ),
      ),
  );

  server.registerTool(
    'alias_update',
    {
      title: 'Update alias',
      description:
        'Change the note, display name, mailbox routing, PGP setting, or pinned state of an ' +
        'alias. Supply at least one field to change. mailbox_id and mailbox_ids are mutually ' +
        'exclusive, and an empty patch is rejected before contacting SimpleLogin. Replacing ' +
        'mailboxes can stop future delivery to removed mailboxes. Returns { ok: true } on ' +
        'success. Use alias_get to read the alias back or alias_set_enabled to enable or disable it.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias to update.'),
        note: z.string().optional().describe('Replace the alias note.'),
        name: z.string().optional().describe('Replace the alias display name.'),
        mailbox_id: z
          .number()
          .int()
          .optional()
          .describe('Set a single owning mailbox by id, replacing current alias mailbox routing.'),
        mailbox_ids: z
          .array(z.number().int())
          .optional()
          .describe('Replace the full set of owning mailboxes by id.'),
        disable_pgp: z
          .boolean()
          .optional()
          .describe('Disable PGP on this alias even if a mailbox supports it.'),
        pinned: z.boolean().optional().describe('Pin or unpin the alias.'),
      }),
      outputSchema: AliasUpdateResultSchema,
      annotations: toolAnnotations('alias_update'),
    },
    (args, ctx) =>
      runTool(AliasUpdateResultSchema, () =>
        client.updateAlias(
          args.alias_id,
          {
            note: args.note,
            name: args.name,
            mailboxId: args.mailbox_id,
            mailboxIds: args.mailbox_ids,
            disablePgp: args.disable_pgp,
            pinned: args.pinned,
          },
          ctx.mcpReq.signal,
        ),
      ),
  );

  server.registerTool(
    'alias_delete',
    {
      title: 'Delete alias',
      description:
        'Permanently delete a SimpleLogin alias by id. This cannot be undone; mail sent to the ' +
        'address afterwards is rejected. Prefer alias_set_enabled with enabled=false to merely ' +
        'disable an alias. Requires confirm=true as an explicit acknowledgement of the deletion.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias to delete.'),
        confirm: z
          .literal(true)
          .describe('Must be set to true to confirm this permanent, irreversible deletion.'),
      }),
      outputSchema: AliasDeleteResponseSchema,
      annotations: toolAnnotations('alias_delete'),
    },
    (args, ctx) =>
      runTool(AliasDeleteResponseSchema, () =>
        client.deleteAlias(args.alias_id, ctx.mcpReq.signal),
      ),
  );

  server.registerTool(
    'alias_set_enabled',
    {
      title: 'Enable/disable alias',
      description:
        'Set enabled=true to enable an alias or enabled=false to disable it. A disabled alias ' +
        'silently blocks incoming mail. Setting an alias to its current state leaves it as is. ' +
        'Returns { enabled } with the resulting state. Use alias_update to change metadata, ' +
        'mailbox routing, PGP, or pinned state.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias to update.'),
        enabled: z
          .boolean()
          .describe('Desired state: true to enable the alias, false to disable it.'),
      }),
      outputSchema: AliasToggleResponseSchema,
      annotations: toolAnnotations('alias_set_enabled'),
    },
    (args, ctx) =>
      runTool(AliasToggleResponseSchema, () =>
        client.setAliasEnabled(args.alias_id, args.enabled, ctx.mcpReq.signal),
      ),
  );

  server.registerTool(
    'alias_options_get',
    {
      title: 'Get alias creation options',
      description:
        'Fetch the options needed to create a custom alias: whether the user can create more ' +
        'aliases (can_create), a prefix suggestion, and the list of available suffixes — each ' +
        'with the signed_suffix required by alias_create_custom. Pass the target website ' +
        'hostname to tailor the suggestion.',
      inputSchema: z.object({
        hostname: z
          .string()
          .optional()
          .describe('Website hostname to tailor the prefix suggestion.'),
      }),
      outputSchema: AliasOptionsSchema,
      annotations: toolAnnotations('alias_options_get'),
    },
    (args, ctx) =>
      runTool(AliasOptionsSchema, () => client.getAliasOptions(args.hostname, ctx.mcpReq.signal)),
  );

  server.registerTool(
    'alias_domains_list',
    {
      title: 'List alias domains',
      description:
        'List the domain choices for random aliases. Returns a bare array of { domain, is_custom } ' +
        'entries. Use domain for random_alias_default_domain in settings_update. Use ' +
        'custom_domain_list for domain IDs and settings, or alias_options_get for the ' +
        'signed_suffix needed by alias_create_custom.',
      outputSchema: DomainListResponseSchema,
      annotations: toolAnnotations('alias_domains_list'),
    },
    (ctx) => runTool(DomainListResponseSchema, () => client.listDomains(ctx.mcpReq.signal)),
  );
}
