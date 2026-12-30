import { createHash } from 'node:crypto';
import { TipCollector, type CommandContext } from '@dyyz1993/xcli-core';
import { z } from 'zod/v4';
import type { ManagedSession } from '../../browser/state.js';
import { getPluginStorage } from '../../executor/foundation.js';
import { checkPluginLoginRequired } from '../../plugin/login-guard.js';
import { installedOrigin, observePluginCommand } from '../../plugin/usage.js';
import { getPluginLoader } from '../../utils/plugin-singleton.js';
import { keySchema } from './model.js';
import { diagnosePlugin, type Diagnosis } from './runs.js';
import { FlowGuard } from './surface.js';

const selector = z.string().trim().min(1).max(512).regex(/^[^\p{Cc}]+$/u);
export const guardSpec = z.strictObject({
  key: keySchema, command: z.literal('assert.assert'),
  params: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('count'), selector, expected: z.number().int().positive().max(1_000_000) }),
    z.strictObject({ type: z.literal('visible'), selector, timeout: z.number().int().min(100).max(30_000).default(5000) }),
  ]),
});
export type GuardSpec = z.infer<typeof guardSpec>;

const usage = '使用 guard <流程标识> assert.assert --type count --selector "选择器" --expected 正整数，或 --type visible --selector "选择器" [--timeout 毫秒]';

/** Do not feed untrusted values through another level of chain or shell parsing. */
export function guardArgs(key: string, [command, ...args]: string[]): GuardSpec {
  const params: Record<string, unknown> = {};
  for (let i = 0; i < args.length; i += 2) {
    const field = /^--(type|selector|expected|timeout)$/.exec(args[i])?.[1];
    const value = args[i + 1];
    if (!field || !value || field in params) throw new FlowGuard(usage);
    params[field] = ['expected', 'timeout'].includes(field) && /^\d+$/.test(value) ? Number(value) : value;
  }
  const parsed = guardSpec.safeParse({ key, command, params });
  if (!parsed.success) throw new FlowGuard(usage);
  return parsed.data;
}

export interface Probe {
  version: string;
  digest: string;
  check(): Promise<{ result: Diagnosis; count?: number }>;
}

export function predicateDigest(spec: GuardSpec, version: string) {
  const p = spec.params;
  return createHash('sha256').update(JSON.stringify([
    spec.command, version, p.type, p.selector, p.type === 'count' ? p.expected : p.timeout,
  ])).digest('hex');
}

/**
 * Explicit read-only allowlist. Never promote arbitrary plugin functions or project
 * overrides into retryable operations. Resolve the loaded site once per run.
 */
export async function loadAssertion(session: ManagedSession, spec: GuardSpec): Promise<Probe | undefined> {
  const loader = await getPluginLoader();
  const site = loader.getCore().loader.getSite('assert');
  const entry = site?.getCommand('assert');
  const origin = site && installedOrigin(site);
  if (!site || !entry || origin?.name !== 'assert' || origin.version !== '1.0.0' ||
    entry.scope !== 'page' || entry.previousHandler || !entry.result ||
    !entry.parameters?.safeParse(spec.params).success) return;
  const { version } = origin;
  const handler = entry.handler;
  const resultSchema = entry.result;
  return {
    version, digest: predicateDigest(spec, version),
    async check() {
      const current = await getPluginLoader();
      if (current !== loader || site.getCommand('assert')?.handler !== handler) return { result: 'unavailable' };
      const params = { ...spec.params };
      const ctx = {
        page: session.page, sessionId: session.id, options: params, args: [], cwd: process.cwd(), site,
        storage: getPluginStorage(site.name), tips: new TipCollector(), config: {}, cliName: 'xbrowser',
        output: { mode: 'text' as const, showTips: false, color: false, emoji: false },
        error: (message: string) => { throw new Error(message); },
      };
      const observe = observePluginCommand(site, entry.name);
      try {
        const login = await checkPluginLoginRequired({ site, command: entry, commandName: entry.name,
          ctx, page: session.page, sessionName: session.name });
        if (!login.ok) {
          observe({ success: false, code: 'LOGIN_REQUIRED' }, 'daemon');
          return { result: 'login' };
        }
        // Plugin-kit augments CommandContext with its portable Page type.
        // The local driver implements the locator subset used by this probe.
        const out = await handler(params, ctx as unknown as CommandContext);
        observe(out, 'daemon');
        if (out.success === false) return { result: diagnosePlugin(site.name, entry.name, out) };
        const data = out.data as Record<string, unknown> | undefined;
        if (out.success !== true || !resultSchema.safeParse(data).success || data?.type !== params.type) {
          return { result: 'structure' };
        }
        const result = diagnosePlugin(site.name, entry.name, out);
        if (params.type === 'count' && typeof data.actual === 'string' && /^\d+$/.test(data.actual)) {
          const count = Number(data.actual);
          if ((count === params.expected) !== (result === 'ok')) return { result: 'structure' };
          return { result, count };
        }
        if (result === 'ok' && (params.type !== 'visible' || data.actual !== 'visible')) return { result: 'structure' };
        return { result };
      } catch (err) {
        observe(err, 'daemon');
        return { result: diagnosePlugin(site.name, entry.name, err) };
      }
    },
  };
}
