import type { ChainExecutionResult } from '../executor.js';
import { outputEnvelope } from './output.js';
import { capOutput, formatCapNotice, resolveOutputCap, type OutputMode } from './output-cap.js';
import { tip } from '@dyyz1993/xcli-core';

/**
 * Cap one chain step's return value (#571). `--full` inside the step's own
 * text turns the cap off for that step. The original step result is left
 * untouched; the notice travels as an info tip so text mode prints it on
 * stderr and json/yaml put it next to the envelope.
 */
function cappedStep(
  step: ChainExecutionResult['steps'][number],
  mode: OutputMode,
): ChainExecutionResult['steps'][number] {
  const capped = capOutput(step.command, step.data, { mode, full: step.raw.includes('--full') });
  if (!capped.truncated) return step;
  return {
    ...step,
    data: capped.data,
    tips: [...(step.tips ?? []), tip.info(formatCapNotice(step.command, capped, resolveOutputCap().maxChars))],
  };
}

/**
 * Every step of a chain with its return value capped (#571) — the one place
 * `xbrowser run`, the stdin mode and the chain printers all go through, so a
 * big step return is cut the same way wherever the commands came from. A
 * failed step is passed through untouched. The caller's result is not mutated.
 */
export function cappedChain(chainResult: ChainExecutionResult, mode: OutputMode): ChainExecutionResult {
  return {
    ...chainResult,
    steps: chainResult.steps.map((step) => (step.success ? cappedStep(step, mode) : step)),
  };
}

export function printChainResult(chainResult: ChainExecutionResult): void {
  for (const rawStep of chainResult.steps) {
    const step = rawStep.success ? cappedStep(rawStep, 'text') : rawStep;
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
    const capped = step.success ? cappedStep(step, mode) : step;
    outputEnvelope(
      { success: capped.success, data: capped.data, message: capped.message, tips: capped.tips, duration: capped.duration },
      { command: capped.command, raw: capped.raw, ...(capped.hookOutputs?.length ? { hooks: capped.hookOutputs } : {}) },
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
