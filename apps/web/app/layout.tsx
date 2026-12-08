import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "Callsift",
  description: "Batch analysis of call recordings: tone, background noise, quality.",
};

// Dark by default. A visitor who picked the light theme gets it before first paint; the
// build pins this script's hash in the Content-Security-Policy (scripts/csp.mjs).
const THEME_BEFORE_PAINT =
  'try{if(localStorage.theme==="light")document.documentElement.dataset.theme="light"}catch{}';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_BEFORE_PAINT }} />
        {/* Synchronous and in <head> on purpose: it runs before the body exists, so it only
            defines window.ink (highlighting, sort order) and never touches React's markup. */}
        {/* eslint-disable-next-line @next/next/no-sync-scripts */}
        <script src="/ink/ink.js" />
      </head>
      <body>
        <a className="skip" href="#main">
          Skip to content
        </a>
        <div id="app">{children}</div>
      </body>
    </html>
  );
}
