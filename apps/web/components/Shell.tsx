"use client";

import { useEffect, useState, type ReactNode } from "react";
import { logout } from "../lib/api";
import { currentTheme, setTheme, type Theme } from "../lib/theme";

const GITHUB = "https://github.com/issamYahiaoui/callsift";
const ALL_PROJECTS = "https://agent-stack.mr-issam-yahiaoui.workers.dev";

/** An icon and no text: a sun in the dark theme, a moon in the light one (drawn by the stylesheet). */
function ThemeButton() {
  const [theme, setThemeState] = useState<Theme>("dark");
  // The page is a static export: the theme on <html> is only readable after hydration.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setThemeState(currentTheme()), []);

  const toggle = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    setThemeState(next);
  };

  return (
    <button
      className="theme"
      type="button"
      aria-label="Light theme"
      title="Light theme"
      aria-pressed={theme === "light"}
      onClick={toggle}
    />
  );
}

export function Shell({ children, onSignOut }: { children: ReactNode; onSignOut?: () => void }) {
  const signOut = async () => {
    await logout().catch(() => {});
    onSignOut?.();
  };

  return (
    <>
      <header className="top">
        <div className="wrap">
          {/* A plain anchor: the dashboard routes on `hashchange`, which a client-side
              <Link> navigation (history.pushState) never fires. */}
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/#/" className="brand">
            Callsift
          </a>
          <nav aria-label="Site">
            <a href={ALL_PROJECTS} data-keep="">
              All projects
            </a>
            <a href={GITHUB} data-keep="">
              GitHub
            </a>
          </nav>
          {onSignOut && (
            <button
              type="button"
              className="theme signout"
              aria-label="Log out"
              title="Log out"
              onClick={() => void signOut()}
            />
          )}
          <ThemeButton />
        </div>
      </header>
      <main id="main" className="wrap page">
        {children}
      </main>
    </>
  );
}
