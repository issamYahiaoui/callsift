"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useState, type ChangeEvent } from "react";
import type { AnalysisResult, OpusContainerStats } from "@callsift/core";
import {
  MAX_INPUT_CHARS,
  PRESETS,
  diffResult,
  formatInput,
  inspectClip,
  parseInput,
  runFusion,
  type ClipEvidence,
  type Preset,
} from "../lib/playground";
import { Block, SortHead, useSort } from "../components/Blocks";

const REPO = "https://github.com/issamYahiaoui/callsift";

const SAMPLES = [
  { id: "none", label: "None", hint: "Fuse the engine outputs alone, as recorded." },
  {
    id: "sample-24k",
    label: "Sample call, 24 kbps",
    hint: "A synthetic call made for this project. Clean codec: it changes nothing.",
    src: "/playground/sample-call.ogg",
  },
  {
    id: "sample-6k",
    label: "Same call, 6 kbps",
    hint: "Re-encoded until the codec drops to narrowband. Listen, then watch audio_quality.",
    src: "/playground/sample-call-6kbps.ogg",
  },
  {
    id: "own",
    label: "Your own .ogg file",
    hint: "Read in this tab only. It is never uploaded.",
  },
] as const;
type SampleId = (typeof SAMPLES)[number]["id"];

const FIELDS: (keyof AnalysisResult)[] = [
  "emotional_tone",
  "emotional_intensity",
  "background_noise_present",
  "background_noise_type",
  "background_noise_severity",
  "audio_quality",
  "speaker_overlap_present",
  "long_silence_present",
  "confidence",
];

const HEADS = ["Field", "Fused now", "Recorded"];

const show = (v: unknown) => (v === "" ? '""' : String(v));

/** Fetches a bundled clip and reads its container, the same code path the Worker uses. */
function useClipEvidence(sample: SampleId, ownFile: File | null) {
  const [evidence, setEvidence] = useState<ClipEvidence | null>(null);

  useEffect(() => {
    let cancelled = false;
    const entry = SAMPLES.find((s) => s.id === sample);
    const load = async (): Promise<ClipEvidence | null> => {
      if (sample === "own") {
        return ownFile ? inspectClip(new Uint8Array(await ownFile.arrayBuffer())) : null;
      }
      if (!entry || !("src" in entry)) return null;
      const res = await fetch(entry.src);
      if (!res.ok) return { ok: false, error: `Could not load the sample clip (${res.status}).` };
      return inspectClip(new Uint8Array(await res.arrayBuffer()));
    };
    load()
      .catch((err: unknown) => ({
        ok: false as const,
        error: `Could not read the clip: ${err instanceof Error ? err.message : String(err)}`,
      }))
      .then((e) => !cancelled && setEvidence(e));
    return () => {
      cancelled = true;
    };
  }, [sample, ownFile]);

  return sample === "none" ? null : evidence;
}

export function Playground() {
  const [preset, setPreset] = useState<Preset>(PRESETS[0]);
  const [text, setText] = useState(() => formatInput(PRESETS[0].input));
  const [sample, setSample] = useState<SampleId>("none");
  const [ownFile, setOwnFile] = useState<File | null>(null);
  const evidence = useClipEvidence(sample, ownFile);
  const editorId = useId();
  const errorsId = useId();

  const parsed = useMemo(() => parseInput(text), [text]);
  const stats: OpusContainerStats | null = evidence?.ok ? evidence.stats : null;
  const run = useMemo(() => (parsed.ok ? runFusion(parsed.input, stats) : null), [parsed, stats]);
  const edited = text !== formatInput(preset.input) || stats !== null;

  const choose = (p: Preset) => {
    setPreset(p);
    setText(formatInput(p.input));
  };

  return (
    <>
      <section className="stack" style={{ gap: 12 }}>
        <p className="eyebrow">Playground</p>
        <h1>Run the fusion rules on recorded engine outputs</h1>
        <p className="lead">
          Callsift asks an audio model, a speech recogniser and a text model about each call, then
          merges their answers with fixed rules into nine fields. The engine outputs below were
          recorded from a live run on public data. The rules run here, in your browser, on whatever
          you type. Nothing you type or pick is sent anywhere.
        </p>
      </section>

      <div role="group" aria-label="Presets" className="chips">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            className="chip"
            aria-pressed={p.id === preset.id}
            onClick={() => choose(p)}
          >
            {p.title}
          </button>
        ))}
      </div>

      <div className="play">
        <section className="card stack" aria-labelledby={`${editorId}-title`}>
          <div className="stack" style={{ gap: 8 }}>
            <h2 id={`${editorId}-title`} className="text-xl">
              {preset.title}
            </h2>
            <p className="muted">{preset.rule}</p>
          </div>
          <SourceNote preset={preset} />
          <div className="field">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={editorId}>Engine outputs (JSON, editable)</label>
              <button
                type="button"
                className="btn outline"
                onClick={() => setText(formatInput(preset.input))}
                disabled={text === formatInput(preset.input)}
              >
                Reset
              </button>
            </div>
            <textarea
              id={editorId}
              className="textarea"
              value={text}
              onChange={(e) => setText(e.target.value)}
              maxLength={MAX_INPUT_CHARS}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              aria-invalid={!parsed.ok}
              aria-describedby={parsed.ok ? undefined : errorsId}
              rows={22}
              wrap="off"
            />
            <p className="meta">
              Try: set <code>asr.longestGapSec</code> to 14, set <code>text.tone</code> to{" "}
              <code>&quot;neutral&quot;</code>, or replace <code>audio</code> with{" "}
              <code>{'{"error": "timeout"}'}</code>.
            </p>
            {!parsed.ok && (
              <ul id={errorsId} role="alert" className="out error m-0 list-none">
                {parsed.errors.map((e) => (
                  <li key={e}>{e}</li>
                ))}
              </ul>
            )}
          </div>
          <ClipPicker
            sample={sample}
            onSample={setSample}
            onFile={setOwnFile}
            evidence={evidence}
          />
        </section>

        <section className="card stack" aria-live="polite" aria-labelledby={`${editorId}-result`}>
          <div className="stack" style={{ gap: 8 }}>
            <h2 id={`${editorId}-result`} className="text-xl">
              Fused result
            </h2>
            <p className="muted">
              Computed just now by <code>fuse()</code> from <code>@callsift/core</code>, the code
              the Worker runs.
            </p>
          </div>
          {!run ? (
            <p className="state warn">Fix the input to see a result.</p>
          ) : !run.ok ? (
            <p role="alert" className="out error">
              {run.error}
            </p>
          ) : (
            <ResultView
              result={run.result}
              notes={run.notes}
              agreement={run.agreement}
              wantTiebreak={run.wantTiebreak}
              recorded={preset.recorded.result}
              edited={edited}
            />
          )}
        </section>
      </div>

      <p className="note">
        Recorded, not live: the audio and text engine outputs come from the committed probe run in{" "}
        <a href={`${REPO}/blob/main/eval/results-probe.jsonl`}>eval/results-probe.jsonl</a>. That
        file does not keep the speech recogniser&apos;s measurements, so each preset uses values
        consistent with the run&apos;s notes; the tests check that every preset reproduces its
        recorded result. No model is called from this page. Uploading real calls and running the
        engines needs a <Link href="/">signed-in deployment</Link>.{" "}
        <a href={REPO}>Source on GitHub</a>.
      </p>
    </>
  );
}

function SourceNote({ preset }: { preset: Preset }) {
  const s = preset.source;
  const label = Object.entries(s.label)
    .map(([k, v]) => `${k} = ${show(v)}`)
    .join(", ");
  return (
    <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      <dt className="text-ink-meta">Clip</dt>
      <dd className="m-0 break-words">
        {s.description}: <a href={s.datasetUrl}>{s.dataset}</a> ({s.license})
      </dd>
      <dt className="text-ink-meta">Dataset label</dt>
      <dd className="m-0 font-mono text-[13px] break-words">{label}</dd>
    </dl>
  );
}

function ClipPicker({
  sample,
  onSample,
  onFile,
  evidence,
}: {
  sample: SampleId;
  onSample: (id: SampleId) => void;
  onFile: (f: File | null) => void;
  evidence: ClipEvidence | null;
}) {
  const name = useId();
  const current = SAMPLES.find((s) => s.id === sample)!;
  const pickFile = (e: ChangeEvent<HTMLInputElement>) => onFile(e.target.files?.[0] ?? null);

  return (
    <fieldset className="field m-0 border-0 p-0">
      <legend className="label mb-2">Codec evidence from a clip (optional)</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {SAMPLES.map((s) => (
          <label
            key={s.id}
            className={`flex min-h-11 cursor-pointer items-center gap-2 rounded-[var(--radius-input)] border px-3.5 text-sm ${
              s.id === sample ? "border-ink" : "border-line-strong"
            }`}
          >
            <input
              type="radio"
              name={name}
              value={s.id}
              checked={s.id === sample}
              onChange={() => onSample(s.id)}
              className="accent-current"
            />
            {s.label}
          </label>
        ))}
      </div>
      <p className="meta">{current.hint}</p>
      {"src" in current && (
        <audio controls preload="none" src={current.src} className="w-full">
          <a href={current.src}>Download the clip</a>
        </audio>
      )}
      {sample === "own" && (
        <input
          type="file"
          accept=".ogg,.opus,audio/ogg"
          onChange={pickFile}
          aria-label="Choose an Ogg/Opus file"
          className="input"
        />
      )}
      {evidence && !evidence.ok && (
        <p role="alert" className="state fail">
          {evidence.error}
        </p>
      )}
      {evidence?.ok && <StatsLine stats={evidence.stats} />}
    </fieldset>
  );
}

function StatsLine({ stats }: { stats: OpusContainerStats }) {
  return (
    <p className="font-mono text-[13px] text-ink-secondary">
      {stats.durationSec.toFixed(1)} s · {stats.kbpsMedian.toFixed(1)} kbps median packet ·{" "}
      {Math.round(stats.narrowbandFraction * 100)}% narrowband · longest quiet run{" "}
      {stats.longestQuietRunSec.toFixed(1)} s
    </p>
  );
}

function ResultView(props: {
  result: AnalysisResult;
  notes: string[];
  agreement: number;
  wantTiebreak: boolean;
  recorded: AnalysisResult;
  edited: boolean;
}) {
  const { result, notes, agreement, wantTiebreak, recorded, edited } = props;
  const changed = diffResult(recorded, result);
  const { sorted, head } = useSort(FIELDS, (f, column) =>
    column === 0 ? f : show(column === 1 ? result[f] : recorded[f]),
  );

  return (
    <div className="stack">
      {changed.length === 0 ? (
        <p className="state ok" data-testid="match">
          Same as the recorded result
        </p>
      ) : (
        <p className="state warn" data-testid="match">
          {changed.length} field{changed.length === 1 ? "" : "s"} differ from the recorded result
        </p>
      )}
      {!edited && changed.length === 0 && (
        <p className="meta">Edit the JSON or pick a clip to see which rules react.</p>
      )}

      <Block title="result.json" copy={JSON.stringify(result, null, 2)}>
        <div className="scroll relative">
          <table className="data whitespace-nowrap" data-testid="result">
            <caption className="sr">The nine output fields</caption>
            <thead>
              <tr>
                {HEADS.map((h, i) => (
                  <SortHead key={h} {...head(i)}>
                    {h}
                  </SortHead>
                ))}
              </tr>
            </thead>
            <tbody className="font-mono text-[13px]">
              {sorted.map((f) => (
                <tr key={f} data-field={f} data-changed={changed.includes(f) || undefined}>
                  <th scope="row" className="font-normal text-ink">
                    {f}
                  </th>
                  <td className={changed.includes(f) ? "font-medium text-ink" : undefined}>
                    {show(result[f])}
                  </td>
                  <td className="text-ink-meta">
                    {show(recorded[f])}
                    {changed.includes(f) && <span className="sr"> (changed)</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Block>

      <div className="stack" style={{ gap: 8 }}>
        <h3 className="text-base">
          Fusion notes <span className="meta">· agreement {agreement.toFixed(2)}</span>
        </h3>
        {notes.length === 0 ? (
          <p className="muted">No rule overrode an engine.</p>
        ) : (
          <ul className="prose" data-testid="notes">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        {wantTiebreak && (
          <p className="muted">
            The engines disagree hard enough that a deployment would ask a third model to break the
            tie. The playground does not call it, so the audio engine&apos;s tone stands.
          </p>
        )}
      </div>
    </div>
  );
}
