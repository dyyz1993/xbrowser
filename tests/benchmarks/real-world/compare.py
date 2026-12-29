"""Read official Stage A timings and Stage B verdicts. Never impute a missing result."""
import argparse
from datetime import datetime
import json
from pathlib import Path

from install import PIN
from launch import flags, sha

DATA = Path("data/real_world_bench.json")
DATA_SHA = "e1495bef65b83c7bcb4cf3bf7a6e515239c6763c620efe1d31749ad6d54f6200"


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def read(path):
    return json.loads(path.read_text())


def seconds(row):
    start, end = (datetime.fromisoformat(row[k]) for k in ("started_at", "ended_at"))
    check(start.tzinfo and end.tzinfo and end > start, "Invalid task clock")
    return (end - start).total_seconds()


def inspect_arm(root, report, arm, counts):
    folder = root / arm
    details = report["arms"][arm]
    ids = report["task_ids"]
    tool = "ego-browser" if arm == "ego" else "xbrowser"
    check(details["tool"] == tool, f"{arm}: tool mismatch")
    if arm != "ego":
        runtime = details["runtime"]
        check(runtime["flags"] == details["flags"] == flags(arm == "accelerated"), f"{arm}: flag drift")
        check(set(runtime["code_calls"]) == set(ids), f"{arm}: task without code or unknown session")
        route = report["smoke"][arm]["route"]
        check(route["click"] == route["fill"] == "trusted" and
              route["accel"] == details["flags"]["XBROWSER_ACCELERATE"], f"{arm}: selector smoke failed")
    meta = read(folder / "run_metadata.json")
    expected = dict(benchmark="real-world-bench", provider="pi", pi_provider=report["provider"],
                    browser_tool=tool, browser_tool_mode="strict", model=report["model"],
                    thinking_level="max", judge_model=report["judge_model"], judge_mode="agent",
                    concurrency=1, iterations=1, planned_task_ids=ids, task_count_planned=len(ids))
    for key, value in expected.items():
        check(meta.get(key) == value, f"{arm}: unexpected {key}")
    check(meta["limits"]["task_timeout_seconds"] == 600 and meta["limits"]["mode"] == "time",
          f"{arm}: unexpected time budget")
    rows = [json.loads(line) for line in (folder / "tasks.jsonl").read_text().splitlines() if line.strip()]
    check(sorted(r["task_id"] for r in rows) == sorted(ids), f"{arm}: missing, extra or duplicate task")
    result = {}
    for row in rows:
        key = row["task_id"]
        label = f"{arm}/{key}"
        check(row["browser_tool"] == tool and row["attempt_count"] == 1, f"{label}: wrong tool or retry")
        for field in ("error", "judge_error", "screenshot_errors", "blocked_by_captcha", "reached_captcha"):
            check(not row.get(field), f"{label}: {field}")
        check(row.get("screenshot_paths") and all(Path(p).is_file() for p in row["screenshot_paths"]),
              f"{label}: missing screenshot")
        audit = read(folder / "close_done" / f"{key}.json")
        check(audit["ok"] is True and audit["task_id"] == key and audit["browser_tool"] == tool,
              f"{label}: session cleanup failed")
        n, passed = counts[key], row["num_rubrics_passed"]
        check(row.get("judged_at") and row["num_rubrics"] == n and isinstance(passed, int)
              and 0 <= passed <= n and row["verdict"] is (passed == n)
              and row["score"] == round(passed / n, 4), f"{label}: invalid judgement")
        result[key] = dict(seconds=seconds(row), success=row["verdict"], rubrics_passed=passed)
    return result


def measure(results):
    x = results["accelerated"]
    ids = set(x)
    totals, ratios = {}, {}
    for arm, rows in results.items():
        check(set(rows) == ids and ids, "Mismatched tasks")
        totals[arm] = dict(successes=sum(r["success"] for r in rows.values()),
                           seconds=sum(r["seconds"] for r in rows.values()),
                           rubrics_passed=sum(r["rubrics_passed"] for r in rows.values()))
        if arm == "accelerated":
            continue
        shared = sorted(i for i in ids if x[i]["success"] and rows[i]["success"])
        speed = (sum(rows[i]["seconds"] for i in shared) / sum(x[i]["seconds"] for i in shared)
                 if shared else None)
        ratios[arm] = dict(shared_successes=len(shared), paired_speedup=speed,
                           all_speedup=totals[arm]["seconds"] / sum(r["seconds"] for r in x.values()),
                           lost=sorted(i for i in ids if rows[i]["success"] and not x[i]["success"]),
                           gained=sorted(i for i in ids if x[i]["success"] and not rows[i]["success"]))
    success_ok = all(totals["accelerated"]["successes"] >= t["successes"] for t in totals.values())
    ratio = ratios["ego"]["paired_speedup"]
    return dict(totals=totals, comparisons=ratios, success_not_lower=success_ok,
                observed_threshold=success_ok and ratio is not None and ratio >= 1.5)


def compare(root, report):
    check(report["framework"] == PIN and report["dataset_sha256"] == sha(DATA) == DATA_SHA,
          "Wrong framework or dataset")
    check(report["prompt_sha256"] == sha(root / "task.j2"), "Prompt drift")
    counts = {t["task_id"]: len(t["rubrics"]) for t in read(DATA)}
    ids = report["task_ids"]
    check(len(ids) == len(set(ids)) and set(ids) <= counts.keys(), "Invalid task selection")
    arms = set(report["arms"])
    check(arms in ({"ego", "accelerated"}, {"ego", "accelerated", "baseline"}), "Invalid arms")
    results = {a: inspect_arm(root, report, a, counts) for a in sorted(arms)}
    summary = measure(results)
    full = len(ids) == len(counts) == 31 and sum(counts.values()) == 154
    standard = (report["provider"], report["model"], report["judge_model"]) == (
        "openai", "gpt-5.6-sol", "openai/gpt-5.6-terra")
    summary.update(task_count=len(ids), full_dataset=full, standard_models=standard,
                   login_policy=report["login_policy"], tasks=results,
                   eligible_for_review=full and standard and "baseline" in arms and summary["observed_threshold"])
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    try:
        record = read(args.out / "pair.json")
        check(record["status"] == "finished", "Run incomplete")
        print(json.dumps(compare(args.out, record), indent=2))
    except (ValueError, OSError, KeyError, TypeError) as exc:
        raise SystemExit(f"Inconclusive: {exc}") from exc
