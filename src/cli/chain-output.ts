import type { ChainExecutionResult } from '../executor.js';
import { outputEnvelope } from './output.js';

export function printChainResult(chainResult: ChainExecutionResult): void {
  for (const step of chainResult.steps) {
    if (step.success) {
      console.log(`[OK] ${step.raw}`);
      if (step.data && typeof step.data === 'object') {
        const d = step.data as Record<string, unknown>;
        if ('success' in d && 'data' in d) {
          const inner = d.data as Record<string, unknown> | undefined;
          if (inner && typeof inner === 'object') {
            for (const [k, v] of Object.entries(inner)) {
              if (k !== 'ok')
                console.log(`     ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
            }
          }
        } else {
          for (const [k, v] of Object.entries(d)) {
            if (k !== 'ok')
              console.log(`     ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
          }
        }
      }
      if (step.tips?.length) {
        for (const tip of step.tips) {
          const text = typeof tip === 'string' ? tip : (tip as { message?: string }).message;
          if (text) console.log(`  💡 ${text}`);
        }
      }
    } else {
      console.error(`[FAIL] ${step.raw}: ${step.message}`);
    }
  }
  if (chainResult.stoppedReason) {
    console.error(`Stopped: ${chainResult.stoppedReason}`);
  }
}

/**
 * The same run as {@link printChainResult}, for `--json`: one envelope per
 * command, on a line of its own, so that a script can read the run as it goes.
 * It is the envelope a single command prints; `meta.raw` says which line of
 * input it answers to. Tips and the reason a chain stopped go to stderr, as
 * they do for a single command — nothing but envelopes reaches stdout.
 *
 * With `--yaml` it is the same envelopes as YAML documents, one per command.
 * A single command's `--yaml` output has no document marker (xcli-core prints
 * bare `key: value` lines), so the stream needs one between documents to stay
 * parseable: the documents are separated by `---`, and the first has none.
 */
export function printChainResultJsonLines(chainResult: ChainExecutionResult, mode: 'json' | 'yaml' = 'json'): void {
  chainResult.steps.forEach((step, index) => {
    if (mode === 'yaml' && index > 0) console.log('---');
    outputEnvelope(
      { success: step.success, data: step.data, message: step.message, tips: step.tips, duration: step.duration },
      { command: step.command, raw: step.raw, ...(step.hookOutputs?.length ? { hooks: step.hookOutputs } : {}) },
      mode,
      { compact: mode === 'json' },
    );
  });
  if (chainResult.stoppedReason) {
    console.error(`Stopped: ${chainResult.stoppedReason}`);
  }
}

export function printChainResultBrief(chainResult: ChainExecutionResult): void {
  for (const step of chainResult.steps) {
    if (step.success) {
      console.log(`[OK] ${step.raw}`);
    } else {
      console.error(`[FAIL] ${step.raw}: ${step.message}`);
    }
  }
  if (chainResult.stoppedReason) {
    console.error(`Stopped: ${chainResult.stoppedReason}`);
  }
}
