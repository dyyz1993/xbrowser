/**
 * Tips on stderr for TEXT mode.
 *
 * Lives next to `output.ts` rather than in it on purpose: a dozen test files stub
 * `output.js` with a fixed list of exports, so anything `browser-routes.ts` imports
 * from there has to be added to every stub. This module imports only the two tip
 * helpers it needs.
 */
import type { Tip } from '@dyyz1993/xcli-core';
import { tipMessage, tipLevel } from './output.js';

/**
 * Warn / error tips of a command in TEXT mode, on stderr with the same ⚠️ marker
 * JSON/YAML mode uses (issue #523: they used to be invisible without `--json` —
 * "Login not carried into the cloud session…" was only ever said in the envelope).
 * Info tips are not printed here: text mode is for humans and they were noise.
 * Direct `console.error`, not `outputError`: a tip is not a failure and must not
 * touch the exit code.
 */
export function printTextModeTips(tips: Array<Tip | string> | undefined): void {
  for (const tip of tips ?? []) {
    const text = tipMessage(tip);
    if (!text || tipLevel(tip) === 'info') continue;
    // eslint-disable-next-line xbrowser-rules/no-raw-output -- same stderr channel as outputEnvelope's tips (output.ts)
    console.error(`  \u{26A0}\u{FE0F} ${text}`);
  }
}
