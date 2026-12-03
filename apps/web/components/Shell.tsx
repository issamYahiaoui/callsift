"use client";

import { useEffect, useState, type ReactNode } from "react";
import { AudioLines, LogOut, Monitor, Moon, Sun, type LucideIcon } from "lucide-react";
import { logout } from "../lib/api";
import { readTheme, writeTheme, THEME_ORDER, type ThemeMode } from "../lib/theme";
import { Button } from "./ui/button";

const THEME_META: Record<ThemeMode, { icon: LucideIcon; label: string }> = {
  auto: { icon: Monitor, label: "Theme: follows your system" },
  light: { icon: Sun, label: "Theme: light" },
  dark: { icon: Moon, label: "Theme: dark" },
};

function ThemeToggle() {
  const [mode, setMode] = useState<ThemeMode>("auto");
  // The page is a static export: the stored theme is only readable after hydration,
  // so it is read in an effect rather than as initial state (avoids a hydration mismatch).
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setMode(readTheme()), []);

  const { icon: ThemeIcon, label } = THEME_META[mode];
  const cycle = () => {
    const next = THEME_ORDER[(THEME_ORDER.indexOf(mode) + 1) % THEME_ORDER.length];
    writeTheme(next);
    setMode(next);
  };

  return (
    <Button variant="ghost" size="icon" onClick={cycle} title={label} aria-label={label}>
      <ThemeIcon />
    </Button>
  );
}

export function Shell({ children, onSignOut }: { children: ReactNode; onSignOut?: () => void }) {
  const signOut = async () => {
    await logout().catch(() => {});
    onSignOut?.();
  };

  return (
    <div className="min-h-dvh">
      {/* Nav is white/95 + blur(24px) with no border and no shadow — the system
          separates it from the page by the blur alone. */}
      <header className="sticky top-0 z-40 bg-background/95 backdrop-blur-[24px]">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 px-4">
          {/* A plain anchor: the dashboard routes on `hashchange`, which a client-side
              <Link> navigation (history.pushState) never fires. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/#/" className="font-display flex items-center gap-2.5 text-[15px] font-medium">
            <span className="grid size-8 place-items-center rounded-[10px] bg-ink text-background">
              <AudioLines className="size-4" />
            </span>
            CallSift{" "}
            <span className="hidden font-normal text-ink-meta sm:inline">Call Audio QA</span>
          </a>
          <div className="flex-1" />
          <ThemeToggle />
          {onSignOut && (
            <Button variant="ghost" size="sm" onClick={signOut}>
              <LogOut /> <span className="hidden sm:inline">Log out</span>
            </Button>
          )}
        </div>
      </header>
      <main className="mx-auto max-w-6xl space-y-4 px-4 pt-2 pb-10">{children}</main>
    </div>
  );
}
