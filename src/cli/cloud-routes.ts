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

  if (sub !== 'status' && sub !== 'sessions' && sub !== 'release' && sub !== 'gc') {
    process.stdout.write(USAGE + '\n');
    process.exitCode = 1;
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
