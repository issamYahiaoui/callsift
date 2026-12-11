"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { login } from "../lib/api";
import { errorMessage } from "../lib/utils";
import { Shell } from "../components/Shell";

const FEATURES = [
  "Tone, noise, quality, overlap and silences, per clip",
  "Under $0.003 per audio-minute, measured not estimated",
  "Per-file failure isolation: one bad file never sinks a batch",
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
    <Shell>
      <div className="play">
        <section className="stack" style={{ gap: 24 }}>
          <div className="stack" style={{ gap: 12 }}>
            <p className="eyebrow">Call audio QA</p>
            <h1>Every customer call, scored for tone and audio health.</h1>
          </div>

          <form onSubmit={submit} className="card stack">
            <div className="field">
              <label htmlFor="login-username">Username</label>
              <input
                id="login-username"
                className="input"
                type="text"
                autoComplete="username"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <div className="field">
              <label htmlFor="login-password">Password</label>
              <input
                id="login-password"
                className="input"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <button type="submit" className="btn" disabled={busy}>
              {busy ? "Signing in…" : "Sign in"}
            </button>
            {error && (
              <p className="state fail" role="alert">
                {error}
              </p>
            )}
          </form>

          <p className="muted">
            Sign in with the username and password configured for this deployment. No account?{" "}
            <Link href="/playground">Try the fusion rules in the playground</Link>, or{" "}
            <a href="/walkthrough.mp4">watch the captioned walkthrough video</a>.
          </p>
        </section>

        <aside className="wash stack" style={{ padding: 32, gap: 24 }}>
          <p className="eyebrow" style={{ color: "inherit" }}>
            What a batch gives you
          </p>
          <ul className="stack m-0 list-none p-0" style={{ gap: 12 }}>
            {FEATURES.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
          <div className="flex flex-wrap gap-3">
            {STATS.map(([n, label]) => (
              <div
                key={label}
                className="rounded-[var(--radius-tile)] border border-white/30 px-4 py-3"
              >
                <div className="stat-digits text-xl" style={{ color: "inherit" }}>
                  {n}
                </div>
                <div className="text-[13px]">{label}</div>
              </div>
            ))}
          </div>
          <p className="text-[13px]">
            Gemini audio, Whisper and Llama cross-check on Cloudflare Workflows.
          </p>
        </aside>
      </div>
    </Shell>
  );
}
