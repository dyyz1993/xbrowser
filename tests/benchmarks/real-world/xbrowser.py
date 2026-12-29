"""XBrowser 1.51.0 adapter for ego_bench. Runs in Stage A and in fresh hook processes."""
from __future__ import annotations

import json
import os
import re
import shlex
import subprocess
from pathlib import Path

from .base import CdpScreenshotParams, CloseResult, InvocationContext, parse_flag_invocation


def checked(name: str | None) -> str:
    if not name or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,110}", name):
        raise ValueError("invalid XBrowser benchmark task id")
    if name != os.environ.get("EGO_BENCH_TASK_ID"):
        raise ValueError("XBrowser task id mismatch")
    return name


class XBrowser:
    name = skill_name = bin_default = "xbrowser"
    bin_env = "XBENCH_BIN"
    guard_applies = True

    def bin(self) -> str:
        # Fail closed outside the private run, never fall back to a user's daemon.
        return os.environ[self.bin_env]

    def detect_invocation(self, bash_command: str) -> InvocationContext | None:
        # Only the command line contains flags. A JS heredoc can itself mention --session.
        line = bash_command.split("\n", 1)[0]
        return parse_flag_invocation(
            bash_command=line, tool_name=self.name, bin_path=self.bin_default,
            instance_flag="--session", value_flags={"--output", "--type"},
        )

    def cleanup_command(self, task_id: str) -> str:
        return shlex.join(["xbrowser", "session", "close", "--session", task_id])

    def instance_constraint(self, task_id: str, mode: str) -> str:
        return f"Use only {shlex.quote(self.bin())} code --session {shlex.quote(task_id)} with JavaScript on stdin."

    def inject_fragment(self, task_id: str, mode: str) -> str:
        return self.instance_constraint(task_id, mode) + " The harness handles teardown."

    def _run(self, *args: str, timeout: int = 5):
        return subprocess.run([self.bin(), *args], stdin=subprocess.DEVNULL, capture_output=True,
                              text=True, timeout=timeout)

    def _has(self, task_id: str) -> bool:
        p = self._run("session", "list", "--session", task_id, "--json")
        if p.returncode:
            raise RuntimeError(p.stderr[-300:] or f"session list rc={p.returncode}")
        data = json.loads(p.stdout)
        if data.get("success") is not True or not isinstance(data["data"]["sessions"], list):
            raise RuntimeError("invalid XBrowser session list")
        return any(s["name"] == task_id for s in data["data"]["sessions"])

    def capture_screenshot(self, *, instance_id: str | None, output_path: str,
                           params: CdpScreenshotParams) -> None:
        name = checked(instance_id)
        if params != CdpScreenshotParams():
            raise ValueError("Only the official viewport PNG preset is supported")
        if not self._has(name):
            raise RuntimeError("No active session: refusing to create a blank page as evidence")
        out = Path(output_path).resolve()
        if out.exists():
            raise FileExistsError(out)
        proc = self._run("screenshot", "--session", name, "--output", str(out), "--type", "png", timeout=12)
        if proc.returncode or not out.exists() or not out.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"):
            raise RuntimeError(proc.stderr[-300:] or "Invalid screenshot")

    def close_targets(self, *, instance_id: str | None) -> CloseResult:
        cmd = self.cleanup_command(instance_id or "")
        try:
            name = checked(instance_id)
            p = self._run("session", "close", "--session", name)
            ok = p.returncode == 0 and not self._has(name)
            return CloseResult(ok, cmd, p.returncode, p.stdout[-500:], p.stderr[-500:],
                               None if ok else "close failed or session still listed")
        except Exception as exc:
            return CloseResult(False, cmd, error=str(exc)[-500:])
