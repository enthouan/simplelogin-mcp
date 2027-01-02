import { z, type ZodType } from 'zod';
import {
  TOOL_CATALOG,
  loadRegisteredToolMetadata,
  type ToolName,
} from '../../../src/tools/catalog.js';

function range(min: number | undefined, max: number | undefined, unit = ''): string {
  const suffix = (count: number) => (unit ? ` ${unit}${count === 1 ? '' : 's'}` : '');
  if (min !== undefined && max !== undefined) return `${min}–${max}${suffix(max)}`;
  if (min !== undefined) return `at least ${min}${suffix(min)}`;
  if (max !== undefined) return `at most ${max}${suffix(max)}`;
  return '';
}

// Keep the descriptions too. They explain handler defaults (page 0, account
// settings) and cross-field rules that a single field schema cannot express.
export function describeInput(schema: ZodType): string {
  const field = z.toJSONSchema(schema, { io: 'input', target: 'draft-7' });
  let type = Array.isArray(field.type) ? field.type.join(' or ') : field.type;
  if (!type) throw new Error('Missing catalog input type');
  if (type === 'array') {
    const item = field.items;
    if (typeof item !== 'object' || Array.isArray(item) || typeof item.type !== 'string') {
      throw new Error('Unsupported catalog array item type');
    }
    type = `array of ${item.type}s`;
  }

  return [
    type,
    field.format,
    field.enum && `one of ${field.enum.join(', ')}`,
    field.const !== undefined && `must be ${String(field.const)}`,
    field.default !== undefined && `default ${JSON.stringify(field.default)}`,
    range(
      field.minimum === Number.MIN_SAFE_INTEGER ? undefined : field.minimum,
      field.maximum === Number.MAX_SAFE_INTEGER ? undefined : field.maximum,
    ),
    range(field.minLength, field.maxLength, 'character'),
    range(field.minItems, field.maxItems, 'item'),
  ]
    .filter(Boolean)
    .join(' · ');
}

function repeatEffect(name: ToolName): string {
  switch (name) {
    case 'alias_delete':
    case 'contact_delete':
    case 'mailbox_delete':
      return 'Deletion is permanent. Check the result before retrying.';
    case 'alias_create_random':
      return 'A second call can create another address.';
    case 'alias_create_custom':
      return 'The requested address may already be taken. Look it up before retrying.';
    case 'contact_create':
      return 'An existing recipient can return { existed: true } instead of a new reverse alias.';
    case 'mailbox_create':
      return 'Check the mailbox list and your inbox for a verification email before retrying.';
    case 'mailbox_update':
      return 'An address change can trigger a verification email. Check pending changes first.';
    default:
      return 'A second call can have an additional effect. Check the first result before retrying.';
  }
}

const metadataByName = await loadRegisteredToolMetadata();

export const TOOL_CATALOG_WITH_INPUTS = TOOL_CATALOG.map((tool) => {
  const { description, annotations, inputSchema, inputs } = metadataByName.get(tool.name)!;
  return {
    ...tool,
    description,
    annotations,
    repeat: annotations.idempotentHint ? undefined : repeatEffect(tool.name),
    inputs: inputs.map((input) => ({
      ...input,
      details: describeInput(inputSchema.shape[input.name] as ZodType),
    })),
  };
});

export const CATEGORY_DETAILS = {
  aliases: {
    label: 'Aliases',
    description: 'Find, create, tune, audit, pause, and safely remove aliases.',
    example: 'List my disabled aliases and include their notes. Do not make any changes.',
  },
  contacts: {
    label: 'Contacts',
    description: 'Create reverse aliases and control who can forward mail.',
    example: 'For alias ID 42, list its contacts and show which ones are blocked.',
  },
  mailboxes: {
    label: 'Mailboxes',
    description: 'Manage verified destinations, defaults, and explicit transfers.',
    example: 'List my mailboxes and identify which verified mailbox is the default.',
  },
  custom_domains: {
    label: 'Custom domains',
    description: 'Inspect domains, update routing, and review deleted-alias trash.',
    example: 'List my custom domains and summarize their settings. Do not make any changes.',
  },
  account: {
    label: 'Account',
    description: 'Check account details, stats, notifications, and alias settings.',
    example: 'Show my lifetime alias, forwarded, replied, and blocked email totals.',
  },
} as const satisfies Record<
  (typeof TOOL_CATALOG)[number]['category'],
  { label: string; description: string; example: string }
>;

export const CATEGORY_ENTRIES = Object.entries(CATEGORY_DETAILS).map(([category, details]) => ({
  category: category as keyof typeof CATEGORY_DETAILS,
  ...details,
  tools: TOOL_CATALOG_WITH_INPUTS.filter((tool) => tool.category === category),
}));
