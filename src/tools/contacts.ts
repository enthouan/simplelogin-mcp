/**
 * @module tools/contacts
 * Contact (reverse-alias) workflow tools for an existing alias: list contacts,
 * create a contact, block/unblock forwarding from a contact, and delete a contact.
 * A contact is the address an alias can send mail *to*; replying through its
 * reverse alias keeps the user's real mailbox hidden from the recipient.
 */
import { z } from 'zod';
import type { ToolRegistrar } from './index.js';
import type { SimpleLoginClient } from '../client/simplelogin.js';
import {
  ContactCreateResponseSchema,
  ContactDeleteResponseSchema,
  ContactListResponseSchema,
  ContactToggleResponseSchema,
} from '../schemas/contact.js';
import { toolAnnotations } from './catalog.js';
import { runTool } from './helpers.js';

export function registerContactTools(server: ToolRegistrar, client: SimpleLoginClient): void {
  server.registerTool(
    'contact_list',
    {
      title: 'List alias contacts',
      description:
        'Find existing contacts for an alias. For alias_id, use the numeric id from alias_list, ' +
        'either alias creation tool, or another known alias record. ' +
        'Use page_id starting at 0, with up to 20 contacts per page. Returns { contacts: [...] } ' +
        'with recipient addresses and block_forward states. ' +
        "Use a contact's id as contact_id in contact_set_blocked or contact_delete. To email " +
        'the contact from an owning mailbox, use reverse_alias_address or the formatted reverse_alias.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias whose contacts to list.'),
        page_id: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Zero-based page number; 20 contacts per page. Defaults to 0.'),
      }),
      outputSchema: ContactListResponseSchema,
      annotations: toolAnnotations('contact_list'),
    },
    (args, ctx) =>
      runTool(ContactListResponseSchema, () =>
        client.listAliasContacts(
          { aliasId: args.alias_id, pageId: args.page_id ?? 0 },
          ctx.mcpReq.signal,
        ),
      ),
  );

  server.registerTool(
    'contact_create',
    {
      title: 'Create alias contact',
      description:
        'Create a contact (reverse alias) on an alias so the user can send mail from the alias ' +
        'to that contact while keeping their real mailbox hidden. Pass the recipient as a bare ' +
        'address ("first@example.com") or an RFC-5322 display form ("First Last ' +
        '<first@example.com>"). Use the returned reverse_alias_address or formatted reverse_alias ' +
        'as the recipient. An existing contact can return only { existed: true }. Use ' +
        'contact_list to look up an existing address if needed. Creating reverse aliases may ' +
        'require a premium SimpleLogin plan.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias to create the contact on.'),
        contact: z
          .string()
          .min(1)
          .describe(
            'Recipient address, optionally with a display name: "Name <addr@example.com>".',
          ),
      }),
      outputSchema: ContactCreateResponseSchema,
      annotations: toolAnnotations('contact_create'),
    },
    (args, ctx) =>
      runTool(ContactCreateResponseSchema, () =>
        client.createContact({ aliasId: args.alias_id, contact: args.contact }, ctx.mcpReq.signal),
      ),
  );

  server.registerTool(
    'contact_set_blocked',
    {
      title: 'Block/unblock alias contact',
      description:
        'Set whether forwarding from a contact to its alias is blocked. Pass blocked=true to stop ' +
        'mail from that contact reaching the user, or blocked=false to allow it again. Requires ' +
        'the alias_id (the contact belongs to it) so the current state can be read first: setting ' +
        'the state it is already in is a no-op. Returns the resulting block_forward state.',
      inputSchema: z.object({
        alias_id: z.number().int().describe('Numeric id of the alias the contact belongs to.'),
        contact_id: z.number().int().describe('Numeric id of the contact to block or unblock.'),
        blocked: z
          .boolean()
          .describe('Desired state: true to block forwarding from the contact, false to allow it.'),
      }),
      outputSchema: ContactToggleResponseSchema,
      annotations: toolAnnotations('contact_set_blocked'),
    },
    (args, ctx) =>
      runTool(ContactToggleResponseSchema, () =>
        client.setContactBlocked(args.alias_id, args.contact_id, args.blocked, ctx.mcpReq.signal),
      ),
  );

  server.registerTool(
    'contact_delete',
    {
      title: 'Delete alias contact',
      description:
        'Permanently delete a contact (reverse alias) by its numeric id. This cannot be undone; ' +
        'the reverse-alias address stops working and the correspondence history for that contact ' +
        'is removed. To merely stop receiving mail from the contact, prefer contact_set_blocked ' +
        'with blocked=true instead. Requires confirm=true as an explicit acknowledgement.',
      inputSchema: z.object({
        contact_id: z.number().int().describe('Numeric id of the contact to delete.'),
        confirm: z
          .literal(true)
          .describe('Must be set to true to confirm this permanent, irreversible deletion.'),
      }),
      outputSchema: ContactDeleteResponseSchema,
      annotations: toolAnnotations('contact_delete'),
    },
    (args, ctx) =>
      runTool(ContactDeleteResponseSchema, () =>
        client.deleteContact(args.contact_id, ctx.mcpReq.signal),
      ),
  );
}
