"""Run with: python3 -m unittest discover -s eval/tests (stdlib only, no API calls)."""

import importlib.util
import json
import pathlib
import unittest

_EVAL = pathlib.Path(__file__).resolve().parent.parent
_SPEC = importlib.util.spec_from_file_location("calibrate_sidecar", _EVAL / "calibrate_sidecar.py")
assert _SPEC and _SPEC.loader
cal = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(cal)


class FitCutTest(unittest.TestCase):
    def test_separable_values_cut_at_the_widest_midpoint(self) -> None:
        f = cal.fit_cut([1.0, 1.5, 2.0], [3.0, 3.5], below=True)
        self.assertEqual(f.cut, 2.5)
        self.assertEqual((f.tpr, f.fpr, f.balanced), (1.0, 0.0, 1.0))

    def test_above_direction(self) -> None:
        f = cal.fit_cut([0.3, 0.5], [0.0, 0.01], below=False)
        self.assertEqual(f.cut, 0.155)
        self.assertEqual(f.balanced, 1.0)

    def test_ties_go_to_the_wider_gap(self) -> None:
        # Cutting at 1.5 or at 5.5 both score 75%; the gap around 5.5 is wider.
        f = cal.fit_cut([1.0, 2.0], [1.0 + 1e-9, 9.0], below=True)
        self.assertEqual(f.balanced, 0.75)
        self.assertEqual(f.cut, 5.5)

    def test_no_signal_fires_on_nothing(self) -> None:
        # Identical distributions: every cut scores 50%, and the quietest one wins.
        f = cal.fit_cut([2.0, 3.0], [2.0, 3.0], below=True)
        self.assertEqual(f.balanced, 0.5)
        self.assertLess(f.cut, 2.0)

    def test_needs_both_classes(self) -> None:
        with self.assertRaises(ValueError):
            cal.fit_cut([1.0], [], below=True)


class SidecarRulesTest(unittest.TestCase):
    C = {
        "bak_present_max": 3.9,
        "bak_low_min": 3.1,
        "bak_medium_min": 2.8,
        "ovrl_slight_max": 2.9,
        "ovrl_severe_max": 2.0,
        "sig_impaired_max": 3.25,
        "overlap_min_fraction": 0.035,
        "yamnet_min_score": 0.15,
        "speech_min_fraction": 0.05,
    }
    OFF = {
        "background_noise_present": False,
        "background_noise_type": "",
        "background_noise_severity": "none",
        "audio_quality": "clear",
        "speaker_overlap_present": False,
        "long_silence_present": False,
    }

    def signals(self, bak=4.1, sig=3.5, ovrl=3.3, fraction=0.0, speech=0.8, quiet=None) -> dict:
        return {
            "dnsmos": {"bak": bak, "sig": sig, "ovrl": ovrl, "bakMin": bak, "ovrlMin": ovrl},
            "overlap": {"fraction": fraction, "seconds": 0.0, "speechFraction": speech},
            "yamnetQuiet": quiet or [],
        }

    def test_clean_measurements_change_nothing(self) -> None:
        self.assertEqual(cal.apply_sidecar(self.OFF, self.signals(), self.C), self.OFF)

    def test_noise_is_raised_with_severity_and_a_named_type(self) -> None:
        quiet = [{"label": "Speech", "score": 0.7}, {"label": "Vehicle", "score": 0.2}]
        out = cal.apply_sidecar(self.OFF, self.signals(bak=2.5, quiet=quiet), self.C)
        self.assertTrue(out["background_noise_present"])
        self.assertEqual(out["background_noise_severity"], "high")
        self.assertEqual(out["background_noise_type"], "road noise")

    def test_no_speech_means_no_noise_claim(self) -> None:
        out = cal.apply_sidecar(self.OFF, self.signals(bak=2.5, speech=0.0), self.C)
        self.assertFalse(out["background_noise_present"])

    def test_rules_only_raise(self) -> None:
        said = {**self.OFF, "speaker_overlap_present": True, "audio_quality": "severely_impaired"}
        out = cal.apply_sidecar(said, self.signals(), self.C)
        self.assertTrue(out["speaker_overlap_present"])
        self.assertEqual(out["audio_quality"], "severely_impaired")

    def test_overlap_and_quality(self) -> None:
        out = cal.apply_sidecar(self.OFF, self.signals(sig=3.0, ovrl=2.5, fraction=0.2), self.C)
        self.assertTrue(out["speaker_overlap_present"])
        self.assertEqual(out["audio_quality"], "slightly_impaired")


class CalibrationFileTest(unittest.TestCase):
    def test_rewrite_touches_only_the_sidecar_block(self) -> None:
        text = (
            '{\n  "silence_threshold_s": 10.0,\n  "sidecar": {\n    "_comment": "old",\n'
            '    "_known_issue": "gone",\n    "bak_present_max": 3.5,\n'
            '    "overlap_min_fraction": 0.02\n  }\n}\n'
        )
        out = cal.rewrite_calibration(
            text, {"bak_present_max": 3.905, "overlap_min_fraction": 0.0357}, "new"
        )
        data = json.loads(out)
        self.assertEqual(data["silence_threshold_s"], 10.0)
        self.assertEqual(
            data["sidecar"],
            {"_comment": "new", "bak_present_max": 3.905, "overlap_min_fraction": 0.0357},
        )

    def test_committed_outputs_match_a_fresh_fit(self) -> None:
        """The thresholds fusion ships with are the ones the committed signals give."""
        manifest, signals, results = cal.load()
        text = cal.CALIBRATION.read_text()
        out, report = cal.build(manifest, signals, results, json.loads(text)["sidecar"])
        self.assertEqual(cal.rewrite_calibration(text, out["values"], cal.COMMENT), text)
        self.assertEqual(report, cal.REPORT.read_text())


if __name__ == "__main__":
    unittest.main()
