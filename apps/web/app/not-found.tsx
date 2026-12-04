import Link from "next/link";
import type { Metadata } from "next";
import { Shell } from "../components/Shell";

export const metadata: Metadata = { title: "Not found · Callsift" };

export default function NotFound() {
  return (
    <Shell>
      <section className="stack" style={{ gap: 12 }}>
        <p className="eyebrow">404</p>
        <h1>This page does not exist</h1>
        <p className="lead">
          The dashboard is at <Link href="/">the home page</Link>, and the fusion rules run in{" "}
          <Link href="/playground">the playground</Link> without signing in.
        </p>
      </section>
    </Shell>
  );
}
