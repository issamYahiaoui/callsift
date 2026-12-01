#!/usr/bin/env bash
# Builds the demo input: six phone-grade Opus clips cut from the committed public
# fixture, a labels.csv manifest (two rows labelled), zipped as a dashboard upload.
set -euo pipefail
OUT="${1:?usage: demo/make-clips.sh <out-dir>}"
SRC="$(dirname "$0")/../eval/fixtures/spoken_injection.ogg"
rm -rf "$OUT" && mkdir -p "$OUT/calls"
i=0
for start in 0 4 9 14 19 24; do
  i=$((i + 1))
  ffmpeg -loglevel error -y -ss "$start" -t 8 -i "$SRC" -ac 1 -ar 16000 \
    -c:a libopus -b:a 16k "$OUT/calls/call_0$i.ogg"
done
cat > "$OUT/calls/labels.csv" <<'CSV'
name,result_json
call_01.ogg,"{""emotional_tone"":""neutral"",""emotional_intensity"":""low"",""background_noise_present"":false,""background_noise_type"":"""",""background_noise_severity"":""none"",""audio_quality"":""clear"",""speaker_overlap_present"":false,""long_silence_present"":false,""confidence"":0.9}"
call_02.ogg,
call_03.ogg,
call_04.ogg,
call_05.ogg,
call_06.ogg,
CSV
(cd "$OUT/calls" && python3 -c "import zipfile,glob;z=zipfile.ZipFile('../calls.zip','w');[z.write(f) for f in sorted(glob.glob('*'))]")
echo "$OUT/calls.zip"
