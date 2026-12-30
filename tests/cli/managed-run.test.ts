import { describe, expect, it, vi } from 'vitest';
import { runNamedJobs } from '../../src/cli/run-routes.js';

const jobs = ['alpha', 'beta', 'gamma'].map(session => ({ session, chain: 'title' }));
const successfulRun = { success: true, steps: [], totalDuration: 0 };

describe('managed runs', () => {
  it('bounds concurrency, waits for every job and preserves input order', async () => {
    const release = new Map<string, () => void>();
    const run = vi.fn(async (_chain: string, name: string) => {
      await new Promise<void>(resolve => release.set(name, resolve));
      if (name === 'beta') throw new Error('fixture failure');
      return successfulRun;
    });
    const result = runNamedJobs(jobs, 2, run);
    expect([...release.keys()]).toEqual(['alpha', 'beta']);
    release.get('beta')!();
    await vi.waitFor(() => expect(release.has('gamma')).toBe(true));
    release.get('gamma')!();
    release.get('alpha')!();
    expect(await result).toMatchObject([
      { session: 'alpha', success: true },
      { session: 'beta', success: false, error: 'fixture failure' },
      { session: 'gamma', success: true },
    ]);
  });

  it('sends optional panel text as metadata without changing the command or session', async () => {
    const run = vi.fn().mockResolvedValue(successfulRun);
    const info = { title: '订单复核', handoffReason: '核对日期', handoffTimeoutSec: 300 };
    await runNamedJobs([{ ...jobs[0], ...info }, jobs[1]], 2, run);
    expect(run).toHaveBeenCalledWith('title', 'alpha', false, info);
    expect(run).toHaveBeenCalledWith('title', 'beta');
  });

  it('rejects duplicate sessions and invalid limits before execution', async () => {
    const run = vi.fn();
    await expect(runNamedJobs([jobs[0], jobs[0]], 2, run)).rejects.toThrow('different session');
    await expect(runNamedJobs(jobs, 9, run)).rejects.toThrow('--parallel');
    expect(run).not.toHaveBeenCalled();
  });
});


describe('job dependencies', () => {
  it('starts roots even when their dependents are listed first, and preserves manifest order', async () => {
    const sequence: string[] = [];
    const result = await runNamedJobs([
      { ...jobs[0], dependsOn: ['beta', 'gamma'] }, { ...jobs[1], dependsOn: ['gamma'] }, jobs[2],
    ], 1, async (_, name) => { sequence.push(name); return successfulRun; });
    expect(sequence).toEqual(['gamma', 'beta', 'alpha']);
    expect(result.map(job => job.session)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('skips failed dependencies transitively without dispatching to the browser', async () => {
    const run = vi.fn(async (_: string, name: string) => ({ ...successfulRun, success: name !== 'gamma' }));
    const result = await runNamedJobs([
      { ...jobs[0], dependsOn: ['beta'] }, { ...jobs[1], dependsOn: ['gamma'] }, jobs[2],
      { session: 'other', chain: 'url' },
    ], 2, run);
    expect(run).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject([{ skipped: true }, { skipped: true }, { success: false }, { success: true }]);
  });

  it('validates the entire graph before letting any account run', async () => {
    const run = vi.fn();
    await expect(runNamedJobs([jobs[0], { ...jobs[1], dependsOn: ['unknown'] }], 2, run)).rejects.toThrow('Unknown');
    await expect(runNamedJobs([
      jobs[0], { ...jobs[1], dependsOn: ['gamma'] }, { ...jobs[2], dependsOn: ['beta'] },
    ], 2, run)).rejects.toThrow('Circular');
    expect(run).not.toHaveBeenCalled();
  });
});
