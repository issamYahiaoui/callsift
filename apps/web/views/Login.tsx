"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { AudioLines, Gauge, ShieldCheck, Waves } from "lucide-react";
import { login } from "../lib/api";
import { errorMessage } from "../lib/utils";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";

const FEATURES = [
  { icon: Waves, text: "Tone, noise, quality, overlap and silences — per clip" },
  { icon: Gauge, text: "Under $0.003 per audio-minute, measured not estimated" },
  { icon: ShieldCheck, text: "Per-file failure isolation: one bad file never sinks a batch" },
];

const STATS = [
  ["<$0.003", "per audio-min"],
  ["9", "fields per clip"],
  ["100%", "failure isolated"],
];

export function Login({ onSignedIn }: { onSignedIn: () => Promise<void> }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username, password);
      await onSignedIn();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    // The auth split is the system's contract: copy and form on the white left,
    // a wash aside on the right.
    <div className="grid min-h-dvh lg:grid-cols-[1fr_minmax(440px,46%)]">
      {/* Form column — ink on the page ground, one gradient accent phrase. */}
      <div className="flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-md space-y-9">
          <div className="font-display flex items-center gap-2.5 text-[15px] font-medium">
            <span className="grid size-9 place-items-center rounded-[10px] bg-ink text-background">
              <AudioLines className="size-4.5" />
            </span>
            CallSift
          </div>

          <div className="space-y-3">
            <p className="font-meta text-[11px] font-medium tracking-[0.05em] text-ink-meta uppercase">
              Call audio QA
            </p>
            <h1 className="font-display text-[30px] leading-[1.15] font-medium tracking-[-0.02em]">
              Every customer call, <span className="text-gradient-blue">scored for tone</span>
              <span className="block text-ink-meta">and audio health.</span>
            </h1>
          </div>

          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-3">
              <Input
                type="text"
                aria-label="Username"
                placeholder="Username"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
              <Input
                type="password"
                aria-label="Password"
                placeholder="Password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <Button type="submit" className="w-full" size="lg" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </Button>
            {error && (
              <p className="text-sm font-medium text-destructive" role="alert">
                {error}
              </p>
            )}
          </form>

          <p className="text-sm text-ink-meta">
            Sign in with the username and password configured for this deployment. No account?{" "}
            <Link href="/playground" className="font-medium text-ink underline underline-offset-4">
              Try the fusion rules in the playground
            </Link>
            .
          </p>
        </div>
      </div>

      {/* Wash aside — blue, the one colour surface on this screen. The diamond
          lattice is mandatory on every wash; a bare gradient is a bug. */}
      <div className="bg-wash-blue relative hidden overflow-hidden lg:block">
        <div className="wash-diamonds absolute inset-0" aria-hidden="true" />

        <svg
          className="pointer-events-none absolute -right-20 -bottom-28 size-[30rem] text-white opacity-15"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M3 12h2m2-4v8m2-11v14m2-9v4m2-7v10m2-6v2m2-5v8m2-4v0"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
          />
        </svg>

        <div className="relative flex h-full flex-col justify-between gap-10 p-10 text-white">
          <p className="font-meta text-[11px] font-medium tracking-[0.05em] uppercase opacity-80">
            CallSift voice platform
          </p>

          <div className="space-y-8">
            <ul className="space-y-4 text-[15px]/6">
              {FEATURES.map(({ icon: FeatureIcon, text }) => (
                <li key={text} className="flex items-start gap-3">
                  <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-white/15">
                    <FeatureIcon className="size-4" />
                  </span>
                  {text}
                </li>
              ))}
            </ul>

            <div className="flex flex-wrap gap-3">
              {STATS.map(([n, label]) => (
                <div key={label} className="rounded-2xl bg-white/12 px-4 py-3">
                  <div className="font-display text-xl font-semibold tracking-[-0.02em] tabular-nums">
                    {n}
                  </div>
                  <div className="font-meta text-xs opacity-75">{label}</div>
                </div>
              ))}
            </div>
          </div>

          <p className="font-meta text-xs opacity-70">
            Gemini audio + Whisper + Llama cross-check · Cloudflare Workflows
          </p>
        </div>
      </div>
    </div>
  );
}
