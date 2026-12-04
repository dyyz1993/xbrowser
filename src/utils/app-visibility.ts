import { execFile } from 'node:child_process';

/**
 * Reveal or hide one running application process on macOS, by PID.
 *
 * A hidden (--headed) session's browser is started hidden so it never takes
 * the user's focus. Bringing it out must act on exactly that process: the user
 * may have the same browser running (same app bundle, another instance), and
 * `open -a <bundle>` activates whichever instance LaunchServices picks — it
 * takes the focus and may still not show the session's window (measured
 * 2026-12-04).
 *
 * The call goes through AppKit's NSRunningApplication over the JavaScript for
 * Automation bridge. No Apple events are sent to other applications, so no
 * Automation permission is asked for.
 */
export async function setAppProcessVisibility(pid: number, visible: boolean): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error(`Showing or hiding a hidden session's window is only available on macOS (this is ${process.platform})`);
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Cannot ${visible ? 'show' : 'hide'} a session without a browser process id (got ${String(pid)})`);
  }
  const script = [
    'ObjC.import("AppKit");',
    `var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid});`,
    'if (app.isNil()) { throw new Error("the browser process is not running (it may have exited)"); }',
    visible ? 'app.unhide;' : 'app.hide;',
    visible ? 'app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps | $.NSApplicationActivateAllWindows);' : '"hidden";',
  ].join('\n');
  await new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(
          `Could not ${visible ? 'show' : 'hide'} the session's window (process ${pid}): ${String(stderr || err.message).trim()}`,
        ));
      } else {
        resolve();
      }
    });
  });
}
