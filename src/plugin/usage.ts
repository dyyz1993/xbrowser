import { classifyFailure, FAIL_CODES } from '../fail-codes.js';
import { recordUsage, type UsageChannel } from '../usage/usage.js';

interface Origin {
  name: string;
  version: string;
}

// Bind observations to the loaded site, not a CLI argument or the package on
// disk at the time of the report. Project overrides must not mask an install.
const origins = new WeakMap<object, Origin>();
const identifier = /^[a-z0-9][\w.-]{0,127}$/i;

export function registerPluginOrigin(site: object, name: string, version: string): void {
  if (identifier.test(name) && /^\d+\.\d+\.\d+([+-][\w.+-]+)?$/.test(version) && version.length <= 128) {
    origins.set(site, { name, version });
  }
}

export function installedOrigin(site: object): Readonly<Origin> | undefined {
  return origins.get(site);
}

export const PLUGIN_ERRORS = {
  condition: 'plugin-condition',
  invalid: 'plugin-invalid',
  structure: 'plugin-structure',
  transient: 'plugin-transient',
  human: 'plugin-needs-human',
} as const;

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** Convert diagnostic data to a small fixed vocabulary before it reaches the usage log. */
function failureClass(result: Record<string, unknown>): string {
  const code = fields(result.data).code ?? fields(result.error).code ?? result.code;
  const message = typeof result.message === 'string' ? result.message : '';
  if (code === 'LOGIN_REQUIRED' || code === FAIL_CODES.loginWall) return FAIL_CODES.loginWall;
  if (code === 'NEEDS_HUMAN' || code === 'HUMAN_HANDOFF' || code === 'CAPTCHA' || code === FAIL_CODES.captcha) return PLUGIN_ERRORS.human;
  if (code === FAIL_CODES.permissionDenied) return FAIL_CODES.permissionDenied;
  const inferred = classifyFailure(message).code;
  if (inferred === FAIL_CODES.captcha || inferred === FAIL_CODES.loginWall || inferred === FAIL_CODES.permissionDenied) {
    return inferred;
  }
  if (/\bHTTP 401\b/i.test(message)) return FAIL_CODES.loginWall;
  if (/\bHTTP 403\b/i.test(message)) return FAIL_CODES.permissionDenied;
  if (/\b(429|5\d\d)\b|rate limit|timeout|timed out|网络|超时|限流|ECONN|ERR_NETWORK|fetch failed/i.test(message)) {
    return PLUGIN_ERRORS.transient;
  }
  // "Missing --selector", a 404, and "no search results" are not evidence of a redesign.
  if (code === FAIL_CODES.selectorNotFound || code === 'SELECTOR_NOT_FOUND' ||
      code === 'RESPONSE_SCHEMA_MISMATCH' || code === 'SITE_CHANGED' ||
      /(?:selector|element) (?:was )?not found|no such element|queryselector returned null|(?:未找到|找不到)(?:目标)?(?:元素|选择器)|(?:选择器|元素)(?:失效|未找到|不存在)|response schema (?:mismatch|changed)/i.test(message)) {
    return PLUGIN_ERRORS.structure;
  }
  return FAIL_CODES.unknown;
}

/** Classify the actual read-only assertion, without changing the plugin's public envelope. */
export function pluginOutcome(plugin: string, command: string, outcome: unknown): string {
  const result = fields(outcome);
  if (result.success !== true) return failureClass(result);
  if (plugin !== 'assert' || command !== 'assert') return 'ok';
  const data = fields(result.data);
  if (typeof data.passed !== 'boolean') return PLUGIN_ERRORS.structure;
  if (data.passed) return 'ok';
  if (typeof data.message === 'string' && data.message.startsWith('Assertion failed:')) {
    if (/SyntaxError|not a valid selector|invalid selector/i.test(data.message)) return PLUGIN_ERRORS.invalid;
    if (data.type === 'visible' && /waitForSelector.*timeout after/i.test(data.message)) return PLUGIN_ERRORS.condition;
    return failureClass(data);
  }
  return PLUGIN_ERRORS.condition;
}

/** One CLI invocation, one final observation. Do not record arguments, return values or raw errors. */
export function observePluginCommand(site: { name: string }, command: string) {
  const origin = origins.get(site);
  const start = Date.now();
  let recorded = false;
  return (outcome: unknown, channel: UsageChannel = 'local'): void => {
    if (recorded || !origin) return;
    recorded = true;
    try {
      if (!identifier.test(site.name) || !identifier.test(command)) return;
      const result = fields(outcome);
      if (typeof result.success !== 'boolean' && !(outcome instanceof Error)) return;
      const errorClass = pluginOutcome(origin.name, command, outcome);
      recordUsage({
        kind: 'command', command: `${site.name} ${command}`, pluginName: origin.name, pluginVersion: origin.version,
        channel, success: errorClass === 'ok', errorClass, durationMs: Date.now() - start,
      });
    } catch {
      // A malformed result must not change execution or trigger a retry.
    }
  };
}
