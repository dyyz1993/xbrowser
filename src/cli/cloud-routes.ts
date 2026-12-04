import { outputEnvelope } from './output.js';
import {
  cloudAccountInfo,
  isCloudSessionLive,
  listCloudSessions,
  releaseCloudSession,
  resolveCloudConfig,
  type CloudConfig,
} from '../cloud/manager.js';
import type { CloudSessionRecord } from '../cloud/types.js';
import { fetchSiteCookies, liveCookies, loadLoginState, resolveCloudLoginDomains, resolveCloudProxy } from '../cloud/login-sync.js';
import { releaseOrphanedCloudSessions } from '../cloud/lifecycle.js';
import { readCloudRegistry } from '../cloud/registry.js';

const USAGE = [
  'Usage: xbrowser cloud <command>',
  '',
  'Commands:',
  '  status              Manager reachable? account, credits, live sessions',
  '  sessions [--all]    Live sessions on the account (with --all: recent ones too)',
  '  release <id>        Release one session by its id',
  '  gc                  Release the sessions xbrowser registered whose owner process is gone',
  '  login               For each site in cloud.login: can Chrome be read for it now, is a copy kept, which proxy',
  '',
  'Logins: `xbrowser config set cloud.login github.com,juejin.cn` carries those sites\' logins from your Chrome',
  '        into every cloud session (read through the chrome-bridge channel; nothing is configured = nothing is read).',
  '',
  'Credentials: XBROWSER_CLOUD_API_KEY, or the notes file (XBROWSER_CLOUD_KEY_FILE / cloud.keyFile).',
  'Manager: XBROWSER_CLOUD_MANAGER, or cloud.manager in ~/.xbrowser/config.json.',
].join('\n');

function brief(record: CloudSessionRecord): Record<string, unknown> {
  return {
    id: record.id,
    status: record.status,
    ...(record.machine_id ? { machine: record.machine_id } : {}),
    ...(record.start_time ? { startedAt: record.start_time } : {}),
    ...(typeof record.duration === 'number' ? { durationSec: record.duration } : {}),
    ...(typeof record.credits_used === 'number' ? { credits: record.credits_used } : {}),
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `xbrowser cloud …` — look after the 极云浏览器 account's sessions: what is
 * alive, what it costs, and releasing what should not run anymore.
 */
export async function handleCloud(
  args: string[],
  options: Record<string, unknown>,
  mode: string,
): Promise<void> {
  const sub = args[0] ?? 'status';
  const command = `cloud ${sub}`;
  const fail = (message: string, data: unknown = null): void => {
    outputEnvelope({ success: false, data, message }, { command }, mode);
    process.exitCode = 1;
  };

  if (sub !== 'status' && sub !== 'sessions' && sub !== 'release' && sub !== 'gc' && sub !== 'login') {
    process.stdout.write(USAGE + '\n');
    process.exitCode = 1;
    return;
  }

  if (sub === 'login') {
    // Nothing here needs the manager: the sites and the route come from the config, Chrome from the bridge
    try {
      const proxy = resolveCloudProxy() ?? null;
      const now = new Date();
      const sites = [];
      for (const domain of resolveCloudLoginDomains()) {
        let chrome: { cookies: number } | { error: string };
        try {
          // Counted as a session gets them: Chrome still lists an expired cookie, the browser drops it
          chrome = { cookies: liveCookies(await fetchSiteCookies(domain, { attempts: 2, timeoutMs: 3000 }), now).length };
        } catch (err) {
          chrome = { error: errorText(err) };
        }
        const copy = loadLoginState(domain, { ttlMs: Number.POSITIVE_INFINITY, now });
        sites.push({
          domain,
          chrome,
          keptCopy: copy ? { cookies: liveCookies(copy.cookies, now).length, savedAt: copy.savedAt, ageSec: Math.max(0, Math.round(copy.ageMs / 1000)) } : null,
        });
      }
      outputEnvelope(
        {
          success: true,
          data: {
            /** The route cloud browsers take; a carried login only survives where the site sees the same exit as the Chrome */
          proxy,
          sites,
          },
        },
        { command },
        mode,
      );
    } catch (err) {
      fail(errorText(err));
    }
    return;
  }

  let cfg: CloudConfig;
  try {
    cfg = resolveCloudConfig();
  } catch (err) {
    fail(errorText(err));
    return;
  }

  if (sub === 'gc') {
    try {
      const result = await releaseOrphanedCloudSessions({ config: cfg });
      outputEnvelope(
        { success: result.failed.length === 0, data: result, ...(result.failed.length > 0 ? { message: `${result.failed.length} session(s) could not be released` } : {}) },
        { command },
        mode,
      );
      if (result.failed.length > 0) process.exitCode = 1;
    } catch (err) {
      fail(errorText(err));
    }
    return;
  }

  if (sub === 'release') {
    const id = args[1];
    if (!id) {
      fail('Which session? Usage: xbrowser cloud release <session id> (see `xbrowser cloud sessions`)');
      return;
    }
    try {
      const released = await releaseCloudSession(cfg, id);
      if (released) {
        outputEnvelope({ success: true, data: { id, released: true } }, { command }, mode);
      } else {
        fail(`Session ${id} is not known to the manager (already released, or never existed)`, { id, released: false });
      }
    } catch (err) {
      fail(errorText(err), { id });
    }
    return;
  }

  try {
    const [account, sessions] = await Promise.all([cloudAccountInfo(cfg), listCloudSessions(cfg)]);
    const live = sessions.filter(isCloudSessionLive);
    if (sub === 'sessions') {
      const shown = options.all === true ? sessions : live;
      outputEnvelope(
        { success: true, data: { live: live.length, total: sessions.length, sessions: shown.map(brief) } },
        { command },
        mode,
      );
      return;
    }
    outputEnvelope(
      {
        success: true,
        data: {
          manager: cfg.manager,
          account,
          liveSessions: live.length,
          /** Sessions this machine's xbrowser has registered (what `cloud gc` looks after) */
          registeredHere: readCloudRegistry().length,
          /** The sites whose logins every cloud session is given (`cloud.login`) */
          logins: resolveCloudLoginDomains(),
          /** The route every cloud browser takes (`cloud.proxy`); null = direct */
          proxy: resolveCloudProxy() ?? null,
          sessions: live.map(brief),
        },
      },
      { command },
      mode,
    );
  } catch (err) {
    fail(errorText(err));
  }
}
