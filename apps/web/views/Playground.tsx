"use client";

import Link from "next/link";
import { useEffect, useId, useMemo, useState, type ChangeEvent } from "react";
import { CheckCircle2, ExternalLink, FileAudio, RotateCcw, TriangleAlert } from "lucide-react";
import type { AnalysisResult, OpusContainerStats } from "@callsift/core";
import { initTheme } from "../lib/theme";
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
import { cn } from "../lib/utils";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/card";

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

  useEffect(() => initTheme(), []);

  const parsed = useMemo(() => parseInput(text), [text]);
  const stats: OpusContainerStats | null = evidence?.ok ? evidence.stats : null;
  const run = useMemo(() => (parsed.ok ? runFusion(parsed.input, stats) : null), [parsed, stats]);
  const edited = text !== formatInput(preset.input) || stats !== null;

  const choose = (p: Preset) => {
    setPreset(p);
    setText(formatInput(p.input));
  };

  return (
    <div className="space-y-4">
      <section className="space-y-3 pt-4">
        <p className="font-meta text-[11px] font-medium tracking-[0.05em] text-ink-meta uppercase">
          Playground
        </p>
        <h1 className="font-display text-[28px] leading-[1.15] font-medium tracking-[-0.02em]">
          Run the fusion rules on recorded engine outputs
        </h1>
        <p className="max-w-3xl text-[15px]/6 text-ink-secondary">
          Callsift asks an audio model, a speech recogniser and a text model about each call, then
          merges their answers with fixed rules into nine fields. The engine outputs below were
          recorded from a live run on public data. The rules run here, in your browser, on whatever
          you type. Nothing you type or pick is sent anywhere.
        </p>
      </section>

      <div role="group" aria-label="Presets" className="flex flex-wrap gap-2">
        {PRESETS.map((p) => (
          <Button
            key={p.id}
            variant={p.id === preset.id ? "default" : "outline"}
            size="sm"
            aria-pressed={p.id === preset.id}
            onClick={() => choose(p)}
          >
            {p.title}
          </Button>
        ))}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>{preset.title}</CardTitle>
            <CardDescription>{preset.rule}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <SourceNote preset={preset} />
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={editorId} className="text-sm font-medium">
                  Engine outputs (JSON, editable)
                </label>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setText(formatInput(preset.input))}
                  disabled={text === formatInput(preset.input)}
                >
                  <RotateCcw /> Reset
                </Button>
              </div>
              <textarea
                id={editorId}
                value={text}
                onChange={(e) => setText(e.target.value)}
                maxLength={MAX_INPUT_CHARS}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                aria-invalid={!parsed.ok}
                aria-describedby={parsed.ok ? undefined : errorsId}
                rows={22}
                className="block w-full resize-y rounded-[var(--radius)] border border-line bg-fill p-3 font-mono text-[13px]/5 text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring aria-[invalid=true]:border-destructive"
              />
              <p className="text-xs text-ink-meta">
                Try: set <code>asr.longestGapSec</code> to 14, set <code>text.tone</code> to{" "}
                <code>&quot;neutral&quot;</code>, or replace <code>audio</code> with{" "}
                <code>{'{"error": "timeout"}'}</code>.
              </p>
              {!parsed.ok && (
                <ul
                  id={errorsId}
                  role="alert"
                  className="space-y-1 rounded-[var(--radius)] bg-crit/10 p-3 text-sm text-crit-foreground"
                >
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
          </CardContent>
        </Card>

        <Card aria-live="polite">
          <CardHeader>
            <CardTitle>Fused result</CardTitle>
            <CardDescription>
              Computed just now by <code>fuse()</code> from <code>@callsift/core</code>, the code
              the Worker runs.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {!run ? (
              <p className="text-sm text-ink-meta">Fix the input to see a result.</p>
            ) : !run.ok ? (
              <p role="alert" className="text-sm font-medium text-crit-foreground">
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
          </CardContent>
        </Card>
      </div>

      <p className="max-w-3xl text-xs/5 text-ink-meta">
        Recorded, not live: the audio and text engine outputs come from the committed probe run in{" "}
        <a className="underline" href={`${REPO}/blob/main/eval/results-probe.jsonl`}>
          eval/results-probe.jsonl
        </a>
        . That file does not keep the speech recogniser&apos;s measurements, so each preset uses
        values consistent with the run&apos;s notes; the tests check that every preset reproduces
        its recorded result. No model is called from this page. Uploading real calls and running the
        engines needs a{" "}
        <Link className="underline" href="/">
          signed-in deployment
        </Link>
        .{" "}
        <a className="underline" href={REPO}>
          Source on GitHub
        </a>
        .
      </p>
    </div>
  );
}

function SourceNote({ preset }: { preset: Preset }) {
  const s = preset.source;
  const label = Object.entries(s.label)
    .map(([k, v]) => `${k} = ${show(v)}`)
    .join(", ");
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
      <dt className="text-ink-meta">Clip</dt>
      <dd className="break-words">
        {s.description} ·{" "}
        <a className="inline-flex items-center gap-1 underline" href={s.datasetUrl}>
          {s.dataset} <ExternalLink className="size-3" aria-hidden="true" />
        </a>{" "}
        ({s.license})
      </dd>
      <dt className="text-ink-meta">Dataset label</dt>
      <dd className="font-mono text-[13px] break-words">{label}</dd>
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
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Codec evidence from a clip (optional)</legend>
      <div className="grid gap-1.5 sm:grid-cols-2">
        {SAMPLES.map((s) => (
          <label
            key={s.id}
            className={cn(
              "flex cursor-pointer items-center gap-2 rounded-[var(--radius)] border px-3 py-2 text-sm",
              s.id === sample ? "border-ink" : "border-line",
            )}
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
      <p className="text-xs text-ink-meta">{current.hint}</p>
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
          className="block w-full text-sm file:mr-3 file:rounded-full file:border file:border-ink file:bg-background file:px-4 file:py-1.5 file:text-ink"
        />
      )}
      {evidence && !evidence.ok && (
        <p role="alert" className="text-sm text-crit-foreground">
          {evidence.error}
        </p>
      )}
      {evidence?.ok && <StatsLine stats={evidence.stats} />}
    </fieldset>
  );
}

function StatsLine({ stats }: { stats: OpusContainerStats }) {
  return (
    <p className="flex items-center gap-2 font-mono text-[12px] text-ink-secondary">
      <FileAudio className="size-4 shrink-0" aria-hidden="true" />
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

  return (
    <div className="space-y-4">
      {changed.length === 0 ? (
        <Badge variant="good" data-testid="match">
          <CheckCircle2 /> Same as the recorded result
        </Badge>
      ) : (
        <Badge variant="warn" data-testid="match">
          <TriangleAlert /> {changed.length} field{changed.length === 1 ? "" : "s"} differ from the
          recorded result
        </Badge>
      )}
      {!edited && changed.length === 0 && (
        <p className="text-xs text-ink-meta">
          Edit the JSON or pick a clip to see which rules react.
        </p>
      )}

      <table className="w-full text-sm" data-testid="result">
        <caption className="sr-only">The nine output fields</caption>
        <thead>
          <tr className="text-left text-xs text-ink-meta">
            <th scope="col" className="py-1 font-medium">
              Field
            </th>
            <th scope="col" className="py-1 font-medium">
              Fused now
            </th>
            <th scope="col" className="py-1 font-medium">
              Recorded
            </th>
          </tr>
        </thead>
        <tbody className="font-mono text-[13px]">
          {FIELDS.map((f) => (
            <tr
              key={f}
              data-field={f}
              className={cn("border-t border-line-subtle", changed.includes(f) && "bg-warn/10")}
            >
              <th scope="row" className="py-1.5 pr-2 text-left font-normal break-all">
                {f}
              </th>
              <td className="py-1.5 pr-2 font-medium">{show(result[f])}</td>
              <td className="py-1.5 text-ink-meta">{show(recorded[f])}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="space-y-1.5">
        <h2 className="text-sm font-medium">
          Fusion notes{" "}
          <span className="font-normal text-ink-meta">· agreement {agreement.toFixed(2)}</span>
        </h2>
        {notes.length === 0 ? (
          <p className="text-sm text-ink-meta">No rule overrode an engine.</p>
        ) : (
          <ul className="list-disc space-y-1 pl-5 text-sm" data-testid="notes">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        {wantTiebreak && (
          <p className="text-sm text-ink-meta">
            The engines disagree hard enough that a deployment would ask a third model to break the
            tie. The playground does not call it, so the audio engine&apos;s tone stands.
          </p>
        )}
      </div>
    </div>
  );
}
