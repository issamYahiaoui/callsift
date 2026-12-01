import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "CallSift Call Audio QA",
  description: "Batch analysis of call recordings — tone, background noise, quality.",
};

// Fonts are self-hosted via @fontsource so `default-src 'self'` holds: Outfit is
// the display face and DM Sans the meta face. The design system's body face is
// MiSans, which has no @fontsource package (the npm `misans` bundle is 45MB of
// CJK subsets), so body copy takes the system UI stack — the same fallback the
// design system itself documents for offline use.
//
// The theme is read from localStorage before paint so a dark-mode user never sees
// a white flash. It is a static string, so it satisfies the strict CSP via a nonce-free
// hash-compatible inline script only if allowed — instead we set it from the client
// bundle in ThemeScript to keep `script-src 'self'` intact.
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div id="app">{children}</div>
      </body>
    </html>
  );
}
