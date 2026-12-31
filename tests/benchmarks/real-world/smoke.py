"""Offline Chromium validation. Only invoked by launch.py."""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time

from ego_bench.browser_tools import BrowserTool, get_browser_tool, make_cmd_classifier
from ego_bench.config import load_config
from ego_bench.skills import resolve_skill_path


def run(argv, task, command="", status=0):
    env = dict(os.environ, EGO_BENCH_TASK_ID=task, EGO_BENCH_BROWSER_TOOL="xbrowser",
               EGO_BENCH_BROWSER_TOOL_MODE="strict", EGO_BENCH_SCREENSHOT_FRAMES_DIR=str(frames))
    out = subprocess.run(argv, env=env, input=command, capture_output=True, text=True, timeout=30)
    if out.returncode != status:
        raise RuntimeError((argv, out.returncode, out.stdout, out.stderr))
    return out.stdout.strip()


def hook(action, task, command="", status=0):
    return run([sys.executable, "-m", "ego_bench.hooks.pi_extension_helper", action], task, command, status)


if not __debug__:
    raise SystemExit("Smoke test requires Python assertions")

cfg = load_config("xbrowser-bench.yaml")
assert cfg.browser_tool_cfg("ego-browser").skill_name == "ego-browser"
assert resolve_skill_path(cfg.browser_tool_cfg("xbrowser").skill_name, "agent-home").is_file()
tool = get_browser_tool("xbrowser")
assert isinstance(tool, BrowserTool)
assert not tool.close_targets(instance_id="wrong").ok
a, b = "smoke-a", "smoke-b"
with tempfile.TemporaryDirectory() as td:
    frames = Path(td) / "frames"
    Path(td, "index.html").write_text("""<button id="btn" onclick="if(event.isTrusted) this.innerText=+this.innerText+1">0</button><input id="note" value="empty" oninput="if(event.isTrusted) this.dataset.real=1">""")
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=td)) as http:
        threading.Thread(target=http.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{http.server_port}/"
        command = "xbrowser code --session smoke-a <<'JS'\nreturn await xb.title();\nJS"
        assert make_cmd_classifier("xbrowser")(command) == "code"
        assert a in hook("inject", a)
        hook("validate", a, command)
        hook("validate", b, command, 1)
        hook("validate", a, "xbrowser code", 1)
        run(["xbrowser", "code", "--session", b], a, status=64)
        def code(task, js):
            return run(["xbrowser", "code", "--session", task], task, js)
        probe = code(a, f'await xb.goto("{url}");' + """
            const c = JSON.parse(process.argv[2]);
            await xb.eval(()=>localStorage.setItem('test','a'));
            await xb.mouse('click',15,15);
            return {session:c.session, route:c.routing, child:process.argv[1], hits:await xb.text('#btn'),
                    mode:c.env.XBROWSER_STEALTH, accel:c.env.XBROWSER_ACCELERATE ?? null,
                    envMode:process.env.XBROWSER_STEALTH, envAccel:process.env.XBROWSER_ACCELERATE};
        """)
        route = json.loads(probe)
        assert route["hits"] == "1" and route["session"] == a and not any(route["route"].values()), route
        assert Path(route["child"]).resolve() == Path(os.environ["XBENCH_REAL"]).with_name("code-child.js")
        assert route["mode"] == route["envMode"] == "fast"
        assert route["envAccel"] == os.environ["XBROWSER_ACCELERATE"]
        if os.environ["XBENCH_EXPECT_FORWARD"] == "1":
            assert route["accel"] == route["envAccel"], route

        hook("screenshot", a, command)
        assert list(frames.glob("*.png")) and (frames/"manifest.jsonl").exists(), list(frames.iterdir())
        assert code(b, f"""await xb.goto("{url}"); return await xb.eval(()=>localStorage.getItem('test') || 'empty');""") == "empty"
        for task, method, script in [
            (a, "click", """await xb.click('#btn'); return await xb.text('#btn');"""),
            (b, "fill", """await xb.fill('#note', 'hello');
                return await xb.eval(()=>document.querySelector('#note').value+
                    document.querySelector('#note').dataset.real);"""),
        ]:
            # TipsManager caches its pre-action self-check for 5 s. Test each independently.
            if method == "fill":
                time.sleep(5.1)
            try:
                result = code(task, script)
                assert result == {"fill":"hello1", "click":"2"}[method], result
                route[method] = "trusted"
            except RuntimeError as exc:
                if "Anti-bot detection blocked" not in str(exc):
                    raise
                route[method] = "blocked by CLI self-check"
                print(f"{method}: {exc}", file=sys.stderr)
        Path(sys.argv[1]).write_text(json.dumps(route))
        for _ in range(2):
            assert json.loads(hook("close", a))["ok"]
        assert "button" in code(b, "return await xb.snapshot();").lower()
        assert json.loads(hook("close", b))["ok"]
        http.shutdown()
print("PASS: transport, scoped sessions, trusted mouse, PNG, cleanup.",
      f"Selector checks: click={route['click']}, fill={route['fill']}")
