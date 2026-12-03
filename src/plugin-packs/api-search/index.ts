/**
 * `api-search` — built-in plugin pack.
 *
 * Ships inside the npm package (dist/plugin-packs/api-search) and is loaded by
 * the plugin loader as a lowest-priority plugin root, so `xbrowser maven search`
 * and the other commands below work without installing anything. A plugin the
 * user installs under the same name takes precedence.
 *
 * Every site here was a one-command plugin directory until 2026-12-04; none had
 * been invoked in six months of archives. They are one file now.
 */
import type { XCLIAPI } from '@dyyz1993/xcli-core';
import { registerSite } from './engine.js';
import { API_SEARCH_SITES } from './providers.js';

export default function apiSearchPack(xcli: XCLIAPI): void {
  for (const site of API_SEARCH_SITES) registerSite(xcli, site);
}
