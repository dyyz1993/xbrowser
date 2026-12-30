import { ok, type CommandResult } from '@dyyz1993/xcli-core';

/**
 * xcli-core accepts plain return values as well as command envelopes. Preserve
 * an explicit failure even when a third-party handler omitted its tips array.
 * Normalizing before forwarding also keeps plain data from disappearing over RPC.
 */
export function normalizePluginResult(value: unknown): CommandResult {
  if (!value || typeof value !== 'object' || !('success' in value) || typeof value.success !== 'boolean') {
    return ok(value);
  }
  const result = value as Partial<CommandResult>;
  return {
    ...result,
    success: value.success,
    data: 'data' in value ? value.data : (value.success ? value : null),
    tips: Array.isArray(result.tips) ? result.tips : [],
  };
}
