"use client";

// shadcn dark mode is class-based: `.dark` on <html>. "auto" tracks the OS setting live.
const KEY = "callsift-theme";
export const THEME_ORDER = ["auto", "light", "dark"] as const;
export type ThemeMode = (typeof THEME_ORDER)[number];

const isThemeMode = (v: string | null): v is ThemeMode => THEME_ORDER.some((m) => m === v);

const media = () => window.matchMedia("(prefers-color-scheme: dark)");

function apply(mode: ThemeMode) {
  const dark = mode === "dark" || (mode === "auto" && media().matches);
  document.documentElement.classList.toggle("dark", dark);
}

// Anything unrecognised in storage (hand-edited, older build) falls back to "auto".
export const readTheme = (): ThemeMode => {
  const stored = localStorage.getItem(KEY);
  return isThemeMode(stored) ? stored : "auto";
};

export function writeTheme(mode: ThemeMode) {
  if (mode === "auto") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, mode);
  apply(mode);
}

export function initTheme() {
  apply(readTheme());
  media().addEventListener("change", () => apply(readTheme()));
}
