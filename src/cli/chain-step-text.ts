/**
 * What one chain step prints under its `[OK]` line in text mode — the one implementation the three chain printers
 * share (`printChainResult`, the thin entry's `printFastChain` and `run <file>`), so a chain reads the same
 * whichever way it was run. This module imports nothing: the thin entry loads it before it knows whether the
 * daemon is warm, and must not pay for the full output layer.
 *
 * A command that attached compact text (`snapshot`, `observe --compact`) prints that text alone, as the single
 * command does — not the header and the verbose list beside it. In a chain a step printed every field, so the
 * same `snapshot` came out at 15,760 characters inside `goto … && snapshot` and 2,074 on its own (2026-12-10,
 * a page of 120 inputs and 120 buttons), and the cut text of a compact list longer than the cap was not printed
 * at all.
 */

/**
 * Text mode prints the compact text a command attached, not the verbose list beside it (#581).
 *
 * `snapshot` and `observe --compact` return both `targets` (7 lines of fields per target) and
 * `compact` (1 line per target). Text mode printed both, so every target came out twice; and
 * because the verbose fields came first, 80 of them already exceeded the cap, and what got
 * cut was the compact list — the very thing the agent operates on. The projection happens
 * before anything is measured, so a default snapshot fits and nothing is cut or written to a
 * file. The verbose fields are in `--json`; a command can also opt back into the full text dump
 * with `verbose: true` in its data (`snapshot --verbose`).
 *
 * Two shapes. When the data holds nothing but what the compact text already says (the header
 * and the target count), the compact text alone is printed. When it holds more
 * (`snapshot --type all` also carries the page outline, the text and the DOM), the verbose
 * `targets` and the header fields go — the compact text repeats them — and everything else is
 * printed as before, the compact text included: it carries the refs.
 */
export function textProjection(data: unknown): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const record = data as Record<string, unknown>;
  if (record.verbose === true || typeof record.compact !== 'string') return data;
  const rest = Object.fromEntries(
    Object.entries(record).filter(([key]) => key === 'compact' || !COMPACT_COVERS.has(key)),
  );
  return Object.keys(rest).length === 1 ? record.compact : rest;
}

/** What the compact text already carries: the header, the targets, and the selector map when asked for */
const COMPACT_COVERS = new Set(['url', 'title', 'screenHash', 'observationId', 'docToken', 'root', 'total', 'targets', 'compact', 'selectors']);

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object';

/**
 * What a step shows in text mode under its `[OK]` line: the inner record when the step result
 * is wrapped as `{ success, data }`, with the compact text in place of the fields it repeats.
 * A step that has nothing to show keeps its value (a string is the compact text or what is left
 * of it after a cut).
 */
export function shownStepData(data: unknown): unknown {
  if (!isObject(data)) return data;
  const inner = 'success' in data && 'data' in data ? data.data : data;
  return textProjection(inner);
}

/**
 * The lines a successful step prints after its `[OK]` line. A string is printed as it is; a
 * record is printed one `key: value` line per field, without `ok`.
 */
export function stepTextLines(data: unknown): string[] {
  const shown = shownStepData(data);
  if (typeof shown === 'string') return [shown];
  if (!isObject(shown)) return [];
  return Object.entries(shown)
    .filter(([key]) => key !== 'ok')
    .map(([key, value]) => `     ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
