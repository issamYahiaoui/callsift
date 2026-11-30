"use client";

// shadcn dark mode is class-based: `.dark` on <html>. "auto" tracks the OS setting live.
const KEY = "callsift-theme";
export const THEME_ORDER = ["auto", "light", "dark"];

const media = () => window.matchMedia("(prefers-color-scheme: dark)");

function apply(mode) {
  const dark = mode === "dark" || (mode === "auto" && media().matches);
  document.documentElement.classList.toggle("dark", dark);
}

export const readTheme = () => localStorage.getItem(KEY) ?? "auto";

export function writeTheme(mode) {
  if (mode === "auto") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, mode);
  apply(mode);
}

export function initTheme() {
  apply(readTheme());
  media().addEventListener("change", () => apply(readTheme()));
}
