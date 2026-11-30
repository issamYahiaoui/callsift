"use client";

// One client-rendered entry: the dashboard is authenticated and fully interactive,
// so there is no server-rendered content to gain here. Routing stays hash-based,
// which keeps deep links working from a static export with no server rewrites.
import { App } from "../App";

export default function Page() {
  return <App />;
}
