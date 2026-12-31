"""Run from the installed framework root. This entry point is local-only."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent

# Fixed paths and flags are embedded, not copied from a possibly modified shell.
WRAPPER = """#!/bin/sh
set -eu
: "${EGO_BENCH_TASK_ID:?missing task}"
case "$EGO_BENCH_TASK_ID" in -*|*[!a-zA-Z0-9_-]*) exit 64 ;; esac
case "$1" in
  code) [ "$#" = 3 ] && [ "$2" = --session ] && [ "$3" = "$EGO_BENCH_TASK_ID" ] || exit 64 ;;
  session) [ "$3" = --session ] && [ "$4" = "$EGO_BENCH_TASK_ID" ] || exit 64
           if [ "$2" = list ]; then [ "$#" = 5 ] && [ "$5" = --json ] || exit 64
           else [ "$#" = 4 ] && [ "$2" = close ] || exit 64
           fi ;;
  screenshot) [ "$#" = 7 ] && [ "$2" = --session ] && [ "$3" = "$EGO_BENCH_TASK_ID" ] && [ "$4" = --output ] && [ "$6" = --type ] && [ "$7" = png ] || exit 64 ;;
  *) exit 64 ;;
esac
"""


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def build():
    binary = os.environ.get("XBENCH_REAL") or shutil.which("xbrowser")
    if not binary:
        raise SystemExit("Set XBENCH_REAL to the absolute path of the compiled dist/cli.js")
    real = Path(binary).expanduser().resolve(strict=True)
    dist = real.parent
    if real.name != "cli.js" or not all((dist / f).is_file() for f in ("code-child.js", "daemon-main.js")):
        raise SystemExit(f"Expected compiled XBrowser CLI and siblings, got {real}")
    package = dist.parent / "package.json"
    pkg = json.loads(package.read_text()) if package.is_file() else {}
    if pkg.get("name", "@xbrowser/cli") != "@xbrowser/cli":
        raise SystemExit(f"Unexpected package at {package}")
    node = shutil.which("node")
    if not node:
        raise SystemExit("Node.js required")
    files = sorted(dist.glob("*.js"))
    hashes = {f.name: sha(f) for f in files}
    digest = hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()
    git = subprocess.run(["git", "-C", dist.parent, "rev-parse", "HEAD"],
                         capture_output=True, text=True) if (dist.parent / ".git").exists() else None
    return dict(real=str(real), version=pkg.get("version"), node=node,
                node_version=subprocess.check_output([node, "--version"], text=True).strip(),
                commit=git.stdout.strip() if git and git.returncode == 0 else None,
                cli_sha256=hashes[real.name], dist_js_sha256=digest,
                accel_modules=[p.name for p in files if b"XBROWSER_ACCELERATE" in p.read_bytes()],
                chromium=os.environ.get("XBROWSER_CHROMIUM_PATH", ""))


def flags(accel):
    return {"XBROWSER_ACCELERATE": "1" if accel else "0", "XBROWSER_STEALTH": "fast"}


@contextlib.contextmanager
def isolated(info, accel, audit):
    if accel and not info["accel_modules"]:
        raise SystemExit("Acceleration is absent in this build. Set XBENCH_REAL or smoke with --baseline.")
    with tempfile.TemporaryDirectory(prefix="xbench-") as directory, socket.socket() as reserved:
        work = Path(directory)
        wrapper = work / "xbrowser"
        reserved.bind(("127.0.0.1", 0))
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = str(s.getsockname()[1])
        private = dict(PATH=directory + os.pathsep + os.environ["PATH"], HOME=directory,
                       LANG=os.environ.get("LANG", "en_US.UTF-8"), XBROWSER_DAEMON_PORT=port,
                       XBROWSER_BRIDGE_HTTP=f"http://127.0.0.1:{reserved.getsockname()[1]}",
                       XBROWSER_USAGE_TELEMETRY="off", XBROWSER_PLUGIN_AUTO_UPDATE="off",
                       XBROWSER_CHROMIUM_PATH=info["chromium"], **flags(accel))
        cmd = [info["node"], info["real"]]
        trace = work / "calls.tsv"
        trace.touch(mode=0o600)
        shell = WRAPPER + """printf '%s\\t%s\\n' "$EGO_BENCH_TASK_ID" "$1" >> """ + shlex.quote(str(trace))
        shell += "\nexec " + shlex.join(["/usr/bin/env", "-i", *(f"{k}={v}" for k,v in private.items()), *cmd])
        wrapper.write_text(shell + ' "$@"\n')
        wrapper.chmod(0o700)
        env = dict(os.environ, PATH=private["PATH"], XBENCH_BIN=str(wrapper),
                   PYTHONPATH=str(Path.cwd()), XBENCH_REAL=info["real"], **flags(accel))
        audit.update(flags=flags(accel), wrapper_sha256=sha(wrapper), daemon_port=port)
        try:
            yield env
        finally:
            audit["code_calls"] = [x.split("\t")[0] for x in trace.read_text().splitlines() if x.endswith("\tcode")]
            # session kill stops only the daemon on our dedicated port. Never use kill-all.
            if trace.stat().st_size:
                subprocess.run([*cmd, "session", "kill", "--session", "xbench-final"], env=private,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, check=True, timeout=15)
            if sha(wrapper) != audit["wrapper_sha256"] or build() != info:
                raise RuntimeError("Wrapper or compiled XBrowser changed during run")


def smoke(info, accel):
    audit = {}
    with isolated(info, accel, audit) as env:
        env["XBENCH_EXPECT_FORWARD"] = "1" if info["accel_modules"] else "0"
        with tempfile.TemporaryDirectory() as tmp:
            proof = Path(tmp, "proof.json")
            subprocess.run([sys.executable, HERE / "smoke.py", proof], check=True, env=env)
            audit["route"] = json.loads(proof.read_text())
    return audit


if __name__ == "__main__":
    if not Path("xbrowser-bench.yaml").is_file():
        raise SystemExit("Run install.py first and cd to the framework root")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", action="store_true", help="fast mode with acceleration disabled")
    args = parser.parse_args()
    info = build()
    print(json.dumps({"build": info, "smoke": smoke(info, not args.baseline)}, indent=2))
