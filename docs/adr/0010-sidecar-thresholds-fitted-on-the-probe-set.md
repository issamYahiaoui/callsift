# 10. Sidecar thresholds fitted on the probe set, sidecar on for batches

Status: accepted

## Context

The acoustic sidecar (DNSMOS P.835, YAMNet and a pyannote overlap head in a
Cloudflare Container) shipped switched off. Its thresholds came from a synthetic
16 kHz sweep and the overlap-detection literature, not from labelled audio, so
its noise, quality and overlap evidence never reached a result. Meanwhile the
probe set showed the engines missing background noise on all 32 DEMAND mixes.

## Decision

Fit the thresholds on the probe set and turn the sidecar on for dashboard
batches.

1. `eval/sidecar_signals.py` runs the sidecar's own `engine.analyze` over the 82
   probe clips whose labels a sidecar rule can change, and commits the
   measurements (`eval/probe/sidecar_signals.jsonl`). This is the only step that
   needs the models and the audio.
2. `eval/calibrate_sidecar.py` fits each threshold as one cut on one measurement
   against the labels: the midpoint between neighbouring values with the best
   balanced accuracy, ties to the widest gap, then to the cut that fires least.
   A fit no better than chance fires on nothing. It fits the measurement, not
   what one engine run missed, so a prompt change does not invalidate it.
3. It reports accuracy with the sidecar off and on, in-sample and leave-one-out
   (`eval/report-sidecar.md`). Thresholds the probe set cannot test
   (`speech_min_fraction`, `yamnet_min_score`, `ovrl_severe_max`) keep their
   values, and the report says why.
4. A unit test refits from the committed files and fails if
   `calibration.json` or the report is stale. A core test replays every clip
   through the real `applySidecar`, so the report describes the rules fusion
   runs.
5. `ACOUSTIC_SIDECAR` takes `false`, `batch` or `true`. The deployed value is
   `batch`: the Workflow gets an analysis service with the sidecar, and
   `/api/analyze-one` keeps one without it, because the container bills
   provisioned memory for every second it is awake and a single short clip pays
   most of that.

## Consequences

Held out, background noise on the DEMAND mixes goes from 0/32 to 20/32 with the
8 clean controls untouched. Car and office noise stay invisible: the phone band
removes the rumble DNSMOS would hear. The overlap rule nets nothing held out,
and the quality rule only backs up the codec floor, which already catches every
starved clip. The noise cut sits just under 8 studio recordings, and on
broadcast audio it raises noise on 26 of 30 windows, so expect it to fire more
often on real calls than on the controls. Labelled calls are what would move it.

A batch clip now also pays for one container run. The audio used to fit the
thresholds is rebuilt from public corpora with `eval/probe/build_probe.py`;
refit after any change to the probe set or the sidecar's models.
