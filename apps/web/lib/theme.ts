"use client";

// Dark by default for everyone; `data-theme="light"` on <html> switches, and the choice is
// remembered under the same key the shared stylesheet's script uses.
const KEY = "theme";
export type Theme = "dark" | "light";

export const currentTheme = (): Theme =>
  document.documentElement.dataset.theme === "light" ? "light" : "dark";

export function setTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // Storage is blocked: the choice lasts until the page closes.
  }
}
