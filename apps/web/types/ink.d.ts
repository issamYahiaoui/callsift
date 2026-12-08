// The shared stylesheet's script (public/ink/ink.js), loaded in <head> before the body
// exists, so it only defines `window.ink` and leaves the React-rendered page alone.
type InkToken = [kind: string, text: string];

interface Window {
  ink?: {
    tokens(source: string, lang: string): InkToken[];
    compare(a: string, b: string, down?: boolean): number;
  };
}
