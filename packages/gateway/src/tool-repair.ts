import { Ajv } from 'ajv';
import { jsonrepair } from 'jsonrepair';
import type { ToolDefinition } from './types.js';

const ajv = new Ajv({ allErrors: true, strict: false });

export type ToolRepairResult =
  | { ok: true; input: unknown; repaired: boolean }
  | { ok: false; error: string };

/**
 * Parses and validates tool-call JSON arguments against the tool's JSON Schema (F-17).
 * Attempts deterministic repair with `jsonrepair` when `JSON.parse` fails.
 */
export function parseAndValidateToolCall(
  rawArguments: string,
  tool?: ToolDefinition,
): ToolRepairResult {
  let parsed: unknown;
  let repaired = false;

  try {
    parsed = JSON.parse(rawArguments || '{}');
  } catch {
    try {
      const fixed = jsonrepair(rawArguments);
      parsed = JSON.parse(fixed);
      repaired = true;
    } catch (err) {
      return {
        ok: false,
        error: `Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (!tool) {
    return { ok: true, input: parsed, repaired };
  }

  const validate = ajv.compile(tool.inputSchema);
  if (validate(parsed)) {
    return { ok: true, input: parsed, repaired };
  }

  const details = (validate.errors ?? [])
    .map((e) => `${e.instancePath || '/'} ${e.message ?? 'invalid'}`)
    .join('; ');
  return {
    ok: false,
    error: `Tool "${tool.name}" arguments failed schema validation: ${details}`,
  };
}
