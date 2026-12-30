import { checkPluginHealth, type PluginHealth } from '../../plugin/health.js';
import type { OverviewPayload } from '../overview-api.js';
import type { WorkView } from './model.js';
import { offlineWork } from './store.js';
import { RunJournal } from './runs.js';

export interface AssetView {
  plugins: Array<{
    name: string;
    version: string;
    source: PluginHealth['source'];
    compatibility: PluginHealth['compatibility']['state'];
    runtime: PluginHealth['runtime']['state'];
  }>;
  closed: Record<string, WorkView>;
  error?: string;
}

/** Refresh on the assets page only. Listing installations must never invoke a plugin or contact its site. */
export function assetReader() {
  let expires = 0;
  let inventory: Promise<AssetView['plugins']> | undefined;
  return async (payload: OverviewPayload): Promise<AssetView> => {
    if (!inventory || Date.now() >= expires) {
      expires = Date.now() + 30_000;
      inventory = checkPluginHealth({ offline: true }).then(report => report.results.map(item => ({
        name: item.name, version: item.installedVersion, source: item.source,
        compatibility: item.compatibility.state, runtime: item.runtime.state,
      })));
    }
    const closed: AssetView['closed'] = {};
    for (const account of payload.accounts ?? []) {
      if (payload.sessions.some(s => s.name === account.name)) continue;
      try {
        closed[account.name] = { ...offlineWork(account), monitor: new RunJournal(account).view() };
      } catch {
        closed[account.name] = { flows: [], jobs: [], error: '无法读取该账号的本机记录。' };
      }
    }
    try { return { closed, plugins: await inventory }; }
    catch { return { closed, plugins: [], error: '插件清单暂时不可用，请稍后刷新。' }; }
  };
}
