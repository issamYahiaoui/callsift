"""Run with: python3 -m unittest discover -s eval/tests (stdlib only, no API calls)."""

import importlib.util
import os
import pathlib
import sys
import unittest
from unittest import mock

_EVAL = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(_EVAL))  # run_eval imports its sibling eval_events
_PATH = _EVAL / "run_eval.py"
_SPEC = importlib.util.spec_from_file_location("run_eval", _PATH)
assert _SPEC and _SPEC.loader
run_eval = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(run_eval)


class ProvenanceTest(unittest.TestCase):
    def test_ci_environment_wins_over_git(self) -> None:
        env = {"PROBE_COMMIT": "abc123def4567890", "PROBE_ENGINE_MODE": "live"}
        with mock.patch.dict(os.environ, env):
            origin = run_eval.run_provenance()
        self.assertEqual(origin["commit"], "abc123def4567890")
        self.assertEqual(origin["engine_mode"], "live")
        self.assertRegex(origin["run_date"], r"^\d{4}-\d{2}-\d{2}$")

    def test_report_states_the_commit_of_the_run(self) -> None:
        rows = [{"commit": "abc123def4567890", "engine_mode": "live", "run_date": "2026-12-02"}] * 3
        text = "\n".join(run_eval.provenance_lines(rows))
        self.assertIn("`abc123def456`", text)
        self.assertIn("ENGINE_MODE=live", text)
        self.assertIn("2026-12-02", text)
        self.assertNotIn("re-run", text)

    def test_rows_without_provenance_say_so(self) -> None:
        text = "\n".join(run_eval.provenance_lines([{"name": "a.ogg"}]))
        self.assertIn("re-run to confirm", text)

    def test_mixed_runs_are_flagged(self) -> None:
        rows = [
            {"commit": "a" * 40, "engine_mode": "live", "run_date": "2026-12-01"},
            {"commit": "b" * 40, "engine_mode": "live", "run_date": "2026-12-02"},
        ]
        self.assertIn("more than one run", "\n".join(run_eval.provenance_lines(rows)))


if __name__ == "__main__":
    unittest.main()
