import {
  closeSession,
  listSessions,
} from '../session/session-client.js';
import { handleSessionHelp } from '../builtins/index.js';
import { outputEnvelope } from './output.js';
import { forwardSessionClose, forwardSessionList, daemonPing } from '../client/daemon-client.js';
import { stopDaemonProcess, killAllDaemonProcesses } from '../daemon/daemon.js';
import { homedir } from 'os';
import { join } from 'path';
import { readdirSync, rmSync } from 'node:fs';

function cleanSessionFiles(): number {
  const dir = join(homedir(), '.xbrowser', 'sessions');
  let count = 0;
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      rmSync(p, { recursive: true, force: true });
      count++;
    }
  } catch { /* no session dir */ }
  return count;
}

export async function handleSession(
  args: string[],
  options: Record<string, unknown>,
  mode: string,
  _cdpEndpoint?: string
): Promise<void> {
  const sub = args[0];

  switch (sub) {
    case 'work':
    case 'queue': {
      const command = 'session ' + sub;
      try {
        if (!args[1] || (sub === 'queue' && !args[2]) || (sub === 'work' && args[2])) {
          throw new Error('Usage: xbrowser session work <name> | session queue <name> <flow-key|review> ...');
        }
        const { forwardSessionWork } = await import('../client/daemon-client.js');
        const data = await forwardSessionWork(args[1], sub === 'queue' ? args.slice(2) : undefined);
        outputEnvelope({ success: true, data }, { command }, mode);
      } catch (error) {
        outputEnvelope({ success: false, data: null, message: error instanceof Error ? error.message : String(error) }, { command }, mode);
        process.exitCode = 1;
      }
      break;
    }
    case 'events': {
      const name = args[1] || (options.session as string) || process.env.XBROWSER_SESSION || 'default';
      try {
        const { forwardSessionEvents } = await import('../client/daemon-client.js');
        const wait = Number(args[3] ?? 0);
        if (!Number.isInteger(wait) || wait < 0 || wait > 25) throw new Error('等待时间须为 0 到 25 秒。');
        const data = await forwardSessionEvents(name, args[2], wait);
        outputEnvelope({ success: true, data }, { command: 'session events' }, mode);
      } catch (error) {
        outputEnvelope({ success: false, data: null, message: error instanceof Error ? error.message : String(error) }, { command: 'session events' }, mode);
        process.exitCode = 1;
      }
      break;
    }
    case 'handoff': {
      const { handleViewer } = await import('./viewer-routes.js');
      await handleViewer([], { ...options, session: args[1] ?? options.session }, mode, _cdpEndpoint);
      break;
    }
    case 'save':
    case 'restore': {
      const name = args[1] || (options.session as string) || process.env.XBROWSER_SESSION || 'default';
      try {
        const { forwardSessionState } = await import('../client/daemon-client.js');
        const data = await forwardSessionState(sub, name);
        outputEnvelope({ success: true, data }, { command: `session ${sub}` }, mode);
      } catch (error) {
        outputEnvelope({ success: false, data: null, message: error instanceof Error ? error.message : String(error) }, { command: `session ${sub}` }, mode);
        process.exitCode = 1;
      }
      break;
    }
    case 'errors': {
      const { listMistakes } = await import('../lib/mistake-ledger.js');
      const errors = listMistakes().map(({ category, occurrences, constrained }) => ({
        category, command: occurrences.at(-1)?.command, count: occurrences.length, constrained,
      }));
      outputEnvelope({ success: true, data: { errors } }, { command: 'session errors' }, mode);
      break;
    }
    case 'close': {
      if (options.all) {
        // Close all sessions (like kill-all but without stopping daemon)
        let count = 0;
        const failed: string[] = [];
        try {
          const sessions = await forwardSessionList();
          for (const s of sessions) {
            try { await forwardSessionClose(s.name); count++; }
            catch { failed.push(s.name); }
          }
        } catch { /* daemon may be down */ }
        const data = { closed: count, all: true, ...(failed.length ? { failed } : {}) };
        if (failed.length) {
          outputEnvelope({ success: false, data, message: '无法关闭 ' + failed.join(', ') + '，请检查运行状态和接管请求。' }, { command: 'session close' }, mode);
          process.exitCode = 1;
        } else outputEnvelope({ success: true, data }, { command: 'session close' }, mode);
      } else {
        const name = (options.session as string) || (options.name as string) || process.env.XBROWSER_SESSION || 'default';
        try { await forwardSessionClose(name); }
        catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Don't delete live session metadata or report success on an explicit
          // daemon refusal. Retain the old local cleanup for offline sessions.
          if (/Daemon error:|\bbusy\b|HUMAN_HANDOFF/i.test(message)) {
            outputEnvelope({ success: false, data: { name }, message }, { command: 'session close' }, mode);
            process.exitCode = 1;
            break;
          }
        }
        await closeSession(name);
        outputEnvelope({ success: true, data: { name } }, { command: 'session close' }, mode);
      }
      break;
    }
    case 'list':
    case 'ls': {
      // 顺带上报 daemon 构建信息（调试"旧 daemon 跑旧代码"用；daemon 不可达时省略）
      let daemon: { version?: string; buildId?: string; startedAt?: string; pid?: number } | undefined;
      try {
        const ping = await daemonPing();
        if (ping && (ping as { ok?: boolean }).ok && 'version' in ping) {
          const info = ping as { version?: string; buildId?: string; startedAt?: string; pid?: number };
          daemon = { version: info.version, buildId: info.buildId, startedAt: info.startedAt, pid: info.pid };
        }
      } catch { /* daemon 信息是增益，失败不阻断列表 */ }
      try {
        const sessions = await forwardSessionList();
        outputEnvelope({ success: true, data: daemon ? { sessions, daemon } : { sessions } }, { command: 'session list' }, mode);
      } catch {
        const sessions = await listSessions();
        outputEnvelope({ success: true, data: { sessions } }, { command: 'session list' }, mode);
      }
      break;
    }
    case 'show':
    case 'hide': {
      // The two deliberate exceptions for a hidden (--headed) session: `show` brings
      // its window out and takes the focus; `hide` puts it away again. Both act on
      // exactly that browser process, never on another instance of the same browser.
      const visible = sub === 'show';
      const command = `session ${sub}`;
      const name = (options.session as string) || (options.name as string) || process.env.XBROWSER_SESSION || 'default';
      let entry: import('../client/daemon-client.js').SessionListEntry | undefined;
      try {
        entry = (await forwardSessionList()).find((s) => s.name === name);
      } catch { /* daemon may be down */ }
      if (!entry) {
        outputEnvelope({ success: false, data: null, message: `Session "${name}" is not open` }, { command }, mode);
        process.exitCode = 1;
      } else if (!entry.pid) {
        outputEnvelope(
          {
            success: false,
            data: entry,
            message: `Session "${name}" is not hidden (mode: ${entry.mode ?? 'unknown'}); there is no hidden window to ${sub}`,
          },
          { command }, mode,
        );
        process.exitCode = 1;
      } else {
        try {
          const { setAppProcessVisibility } = await import('../utils/app-visibility.js');
          await setAppProcessVisibility(entry.pid, visible);
          outputEnvelope(
            {
              success: true,
              data: { name, pid: entry.pid, appBundle: entry.appBundle },
              message: visible ? `Session "${name}" is now visible and in front` : `Session "${name}" is hidden again`,
            },
            { command }, mode,
          );
        } catch (error) {
          outputEnvelope(
            { success: false, data: entry, message: error instanceof Error ? error.message : String(error) },
            { command }, mode,
          );
          process.exitCode = 1;
        }
      }
      break;
    }
    case 'kill': {
      const name = (options.session as string) || (options.name as string) || process.env.XBROWSER_SESSION || 'default';
      try { await forwardSessionClose(name); } catch { /* ignore */ }
      await closeSession(name);
      try { await stopDaemonProcess(); } catch { /* ignore */ }
      outputEnvelope({ success: true, data: { name, killed: true, daemon: 'stopped' } }, { command: 'session kill' }, mode);
      break;
    }
    case 'kill-all': {
      try {
        const sessions = await forwardSessionList();
        for (const s of sessions) {
          try { await forwardSessionClose(s.name); } catch { /* ignore */ }
        }
      } catch { /* daemon may be down */ }
      try { await killAllDaemonProcesses(); } catch { /* ignore */ }
      const cleaned = cleanSessionFiles();
      outputEnvelope({ success: true, data: { sessionsCleaned: cleaned, daemon: 'killed' } }, { command: 'session kill-all' }, mode);
      break;
    }
    case undefined:
    case 'help':
      process.stdout.write(handleSessionHelp() + '\n');
      break;
    default: {
      const message = sub === 'open'
        ? 'Sessions start automatically. Use xbrowser goto <url> --session <name> to open a page.'
        : 'Unknown session subcommand "' + sub + '". Run xbrowser session --help.';
      outputEnvelope({ success: false, data: null, message }, { command: 'session ' + sub }, mode);
    }
  }
}
