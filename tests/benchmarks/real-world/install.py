"""Install once into a fresh, disposable checkout of the benchmark framework."""
import subprocess
import sys
from pathlib import Path

PIN = "f566ac293e4e6bd80c4e9b062b5699f04eac41f4"
HERE = Path(__file__).resolve().parent


def install(root):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(root), *args])
    if git("rev-parse", "HEAD").decode().strip() != PIN:
        raise SystemExit(f"Use a fresh checkout at {PIN}")
    reg = root / "ego_bench/browser_tools/__init__.py"
    name = root / "ego_bench/browser_tools/xbrowser.py"
    skill = root / "agent-home/.pi/agent/skills/xbrowser/SKILL.md"
    config = root / "xbrowser-bench.yaml"
    if git("diff", "HEAD", "--", "ego_bench/browser_tools", "config.yaml") or any(
        p.exists() for p in [name, skill, config]
    ):
        raise SystemExit("Modified or already installed. Use another fresh checkout.")
    skill.parent.mkdir(parents=True, exist_ok=True)
    skill.write_bytes((HERE / "SKILL.md").read_bytes())
    name.write_bytes((HERE / "xbrowser.py").read_bytes())
    upstream = (root / "config.yaml").read_text()
    upstream = upstream.replace("retry_count: 2", "retry_count: 0").replace("judge:\n", "judge:\n  retry_max: 1\n")
    config.write_text(upstream + """
browser_tools:
  xbrowser:
    bin_env: XBENCH_BIN
    bin_default: xbrowser
    skill_name: xbrowser
""")
    with reg.open("a") as out:
        out.write("\nfrom .xbrowser import XBrowser\nregister_browser_tool(XBrowser)\n")


if __name__ == "__main__":
    install(Path(sys.argv[1]).resolve())
