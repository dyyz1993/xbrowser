import type { PluginRun } from './runs.js';

// Count successful outcomes separately from automatic recovery. A direct pass is not a recovery.
export function summarize(runs: readonly PluginRun[]) {
  const values = runs.map(r => r.automationMs).sort((a, b) => a - b);
  const samples = values.length;
  return {
    samples, passed: runs.filter(r => r.result === 'ok').length,
    recovered: runs.filter(r => r.mode === 'automatic' && r.result === 'ok').length,
    assisted: runs.filter(r => r.humanMs || r.mode === 'human').length,
    p50Ms: values[Math.ceil(samples * 0.5) - 1] ?? null, p95Ms: values[Math.ceil(samples * 0.95) - 1] ?? null,
    humanMs: runs.reduce((sum, r) => sum + r.humanMs, 0),
  };
}

/** Newest first, one account at a time. Compare like work, never mix a human wait into a speed signal. */
export function slowdowns(runs: readonly PluginRun[]) {
  const groups = new Map<string, PluginRun[]>();
  for (const run of runs) {
    if (run.result !== 'ok' || (run.mode !== 'automatic' && run.mode !== 'direct')) continue;
    const key = JSON.stringify([run.plugin, run.version, run.command, run.flow, run.mode]);
    const group = groups.get(key) ?? [];
    if (group.length < 10) group.push(run);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap(group => {
    if (group.length !== 10) return [];
    const current = group.slice(0, 5), previous = group.slice(5);
    const currentMs = summarize(current).p50Ms!, previousMs = summarize(previous).p50Ms!;
    if (currentMs < previousMs * 1.5 || currentMs - previousMs < 150) return [];
    const fields = ['checkMs', 'replayMs', 'verifyMs'] as const;
    const median = (items: PluginRun[], field: typeof fields[number]) => items.map(r => r[field]).sort((a, b) => a - b)[2];
    const changes = fields.map(field => ({ field, delta: median(current, field) - median(previous, field) }));
    const stage = changes.sort((a, b) => b.delta - a.delta)[0];
    const { plugin, version, command, flow, mode } = current[0];
    return [{ plugin, version, command, flow, mode, previousMs, currentMs, stage: stage.delta > 0 ? stage.field : 'other' as const }];
  });
}
