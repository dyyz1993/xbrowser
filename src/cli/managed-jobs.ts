import { readFileSync } from 'node:fs';
import { z } from 'zod/v4';
import { MAX_HANDOFF_SECONDS } from '../human-handoff-gate.js';
import type { forwardManagedRun } from '../client/daemon-client.js';
import { sanitizeSessionName } from '../utils/session-name.js';
import { errMsg } from '../utils/error.js';

const manifest = z.object({
  jobs: z.array(z.object({
    session: z.string(),
    chain: z.string().trim().min(1),
    dependsOn: z.array(z.string().min(1)).max(99).optional(),
    title: z.string().trim().min(1).max(80).optional(),
    handoffReason: z.string().trim().min(1).max(200).optional(),
    handoffTimeoutSec: z.number().int().min(1).max(MAX_HANDOFF_SECONDS).optional(),
  })).min(1).max(100),
});

export async function runNamedJobs(
  jobs: z.infer<typeof manifest>['jobs'],
  limit: number,
  run: typeof forwardManagedRun,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error('--parallel must be an integer from 1 to 8');
  const names = jobs.map(job => sanitizeSessionName(job.session));
  if (new Set(names).size !== names.length) throw new Error('Each job must use a different session name');
  // Validate the whole dependency graph before dispatching even an unrelated root.
  const dependencies = jobs.map(job => (job.dependsOn ?? []).map(dep => {
    const pos = names.indexOf(sanitizeSessionName(dep));
    if (pos < 0) throw new Error('Unknown dependency: ' + dep);
    return pos;
  }));
  const visiting = new Set<number>();
  const checked = new Set<number>();
  const check = (index: number) => {
    if (visiting.has(index)) throw new Error('Circular dependency: ' + names[index]);
    if (checked.has(index)) return;
    visiting.add(index);
    dependencies[index].forEach(check);
    visiting.delete(index);
    checked.add(index);
  };
  jobs.forEach((_, i) => check(i));

  const results: Array<{ session: string; success: boolean; result?: Awaited<ReturnType<typeof run>>; error?: string; skipped?: boolean }> = [];
  const pending = new Set(jobs.map((_, index) => index));
  const running = new Map<number, Promise<void>>();
  const execute = async (index: number) => {
    const { session, chain, title, handoffReason, handoffTimeoutSec } = jobs[index];
    try {
      const result = title || handoffReason || handoffTimeoutSec
        ? await run(chain, session, false, { title, handoffReason, handoffTimeoutSec })
        : await run(chain, session);
      results[index] = { session, success: result.success, result };
    } catch (error) {
      results[index] = { session, success: false, error: errMsg(error) };
    }
  };
  while (pending.size || running.size) {
    for (const index of pending) {
      if (running.size >= limit) break;
      const needs = dependencies[index];
      if (!needs.every(dep => results[dep])) continue;
      pending.delete(index);
      const failed = needs.filter(dep => !results[dep].success);
      if (failed.length) {
        results[index] = { session: jobs[index].session, success: false, skipped: true,
          error: 'Dependency failed: ' + failed.map(i => names[i]).join(', ') };
      } else {
        running.set(index, execute(index).finally(() => { running.delete(index); }));
      }
    }
    if (running.size) await Promise.race(running.values());
  }
  return results;
}

export async function runManifest(filePath: string, parallel: unknown, run: typeof forwardManagedRun) {
  const { jobs } = manifest.parse(JSON.parse(readFileSync(filePath, 'utf8')));
  const results = await runNamedJobs(jobs, parallel === undefined ? 2 : Number(parallel), run);
  const failures = results.filter(job => !job.success);
  const message = failures.length ? `Jobs failed: ${failures.map(job => job.session).join(', ')}` : undefined;
  return { success: !failures.length, results, message };
}
