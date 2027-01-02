/**
 * @module tools/helpers
 * Shared output-schema validation and safe MCP result formatting. Successful calls
 * return the same validated value in structured content and pretty-printed JSON
 * text. Failures become MCP error results with no structured success data.
 */
import { z } from 'zod';
import type {
  ToolErrorResult,
  ToolResultWithStructuredContent,
} from '@modelcontextprotocol/server';
import {
  AliasMutationError,
  ContactMutationError,
  CustomDomainMutationError,
  MailboxMutationError,
  SettingsMutationError,
  SimpleLoginAPIError,
} from '../client/simplelogin.js';
import { redactSecrets } from '../logger.js';

/** Validate once, then render the same public value for structured and text clients. */
export function jsonResult<S extends z.ZodType>(
  schema: S,
  data: unknown,
): ToolResultWithStructuredContent<z.output<S>> {
  const structuredContent = schema.parse(data);
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}

/** Convert a thrown value into an MCP error result with a readable message. */
export function errorResult(error: unknown): ToolErrorResult {
  return { content: [{ type: 'text', text: redactSecrets(describeError(error)) }], isError: true };
}

/**
 * Validate a client result against the public output schema and always return a
 * tool result — never throw. Known API, mutation, and validation errors stay useful.
 */
export async function runTool<S extends z.ZodType>(
  schema: S,
  action: () => Promise<unknown>,
): Promise<ToolResultWithStructuredContent<z.output<S>> | ToolErrorResult> {
  try {
    return jsonResult(schema, await action());
  } catch (error) {
    return errorResult(error);
  }
}

function describeError(error: unknown): string {
  if (error instanceof SimpleLoginAPIError) {
    const status = error.status === 0 ? 'no response' : `HTTP ${error.status}`;
    return `SimpleLogin API error (${status}) on ${error.endpoint}: ${error.message}`;
  }
  if (
    error instanceof AliasMutationError ||
    error instanceof ContactMutationError ||
    error instanceof CustomDomainMutationError ||
    error instanceof MailboxMutationError ||
    error instanceof SettingsMutationError
  ) {
    return error.message;
  }
  if (error instanceof z.ZodError) {
    const issues = error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return `Response validation failed: ${issues}`;
  }
  return 'Tool execution failed. No further details are available.';
}
