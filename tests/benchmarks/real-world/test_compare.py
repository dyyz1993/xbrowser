"""Synthetic records exercise accounting only. Run from the pinned framework root."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest

from compare import DATA, DATA_SHA, PIN, compare, flags, measure, read, sha


def row(seconds, success=True):
    return dict(seconds=seconds, success=success, rubrics_passed=int(success))


class CompareTest(unittest.TestCase):
    def test_threshold_is_speed_not_time_saved(self):
        a = {"a": row(2), "b": row(4)}
        b = {"a": row(1), "b": row(8)}
        result = measure(dict(ego=b, accelerated=a))
        self.assertTrue(result["observed_threshold"])
        self.assertEqual(result["comparisons"]["ego"]["paired_speedup"], 1.5)

    def test_short_failures_cannot_win(self):
        a = {"a": row(2), "b": row(.1, False)}
        b = {"a": row(9), "b": row(20)}
        result = measure(dict(ego=b, accelerated=a))
        self.assertFalse(result["observed_threshold"])
        self.assertEqual(result["comparisons"]["ego"]["paired_speedup"], 4.5)
        self.assertEqual(result["comparisons"]["ego"]["lost"], ["b"])

    def test_no_shared_success(self):
        a = {"a": row(.01, False)}
        result = measure(dict(ego=a, accelerated=a))
        self.assertFalse(result["observed_threshold"])
        self.assertIsNone(result["comparisons"]["ego"]["paired_speedup"])

    def test_regression_against_baseline(self):
        a = {"a": row(1), "b": row(1, False)}
        b = {"a": row(5), "b": row(2, False)}
        c = {"a": row(5), "b": row(2)}
        self.assertFalse(measure(dict(ego=b, accelerated=a, baseline=c))["observed_threshold"])

    def test_complete_run_and_bad_evidence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prompt = root / "task.j2"
            prompt.write_text("synthetic fixture")
            counts = {t["task_id"]: len(t["rubrics"]) for t in read(DATA)}
            ids = list(counts)
            plan = dict(framework=PIN, dataset_sha256=DATA_SHA, prompt_sha256=sha(prompt), task_ids=ids,
                        model="gpt-5.6-sol", provider="openai", judge_model="openai/gpt-5.6-terra",
                        arms={}, smoke={}, login_policy="synthetic")
            for arm in ["ego", "accelerated", "baseline"]:
                folder = root / arm
                (folder / "close_done").mkdir(parents=True)
                tool = "ego-browser" if arm == "ego" else "xbrowser"
                env = flags(arm == "accelerated")
                plan["arms"][arm] = dict(tool=tool, flags=env, runtime=dict(flags=env, code_calls=ids))
                plan["smoke"][arm] = dict(route=dict(click="trusted", fill="trusted", accel=env["XBROWSER_ACCELERATE"]))
                meta = dict(benchmark="real-world-bench", provider="pi", pi_provider="openai",
                            browser_tool=tool, browser_tool_mode="strict", model=plan["model"],
                            thinking_level="max", judge_model=plan["judge_model"], judge_mode="agent",
                            concurrency=1, iterations=1, planned_task_ids=ids, task_count_planned=len(ids),
                            limits=dict(mode="time", task_timeout_seconds=600))
                (folder / "run_metadata.json").write_text(json.dumps(meta))
                rows = []
                for key, n in counts.items():
                    (folder / "close_done" / f"{key}.json").write_text(json.dumps(
                        dict(ok=True, browser_tool=tool, task_id=key)))
                    end = 2 if arm == "accelerated" else 3
                    rows.append(dict(task_id=key, browser_tool=tool, attempt_count=1, score=1, verdict=True,
                                     started_at="2026-01-01T00:00:00Z", ended_at=f"2026-01-01T00:00:0{end}Z",
                                     judged_at="2026-01-02", screenshot_paths=[str(prompt)],
                                     num_rubrics=n, num_rubrics_passed=n))
                def write(items):
                    (folder / "tasks.jsonl").write_text("\n".join(map(json.dumps, items)))
                write(rows)
            self.assertTrue(compare(root, plan)["eligible_for_review"])
            altered = deepcopy(plan)
            altered["arms"]["accelerated"]["runtime"]["code_calls"] = ids[:-1]
            with self.assertRaises(ValueError):
                compare(root, altered)
            for changes in [dict(judge_error="error"), dict(score=None), dict(screenshot_paths=[]),
                            dict(blocked_by_captcha=True), dict(attempt_count=2), dict(num_rubrics=0),
                            dict(ended_at=rows[0]["started_at"])]:
                write([dict(rows[0], **changes), *rows[1:]])
                with self.assertRaises(ValueError):
                    compare(root, plan)
            for bad in [rows[:-1], rows + [rows[0]]]:
                write(bad)
                with self.assertRaises(ValueError):
                    compare(root, plan)


if __name__ == "__main__":
    unittest.main()
