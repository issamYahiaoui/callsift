import type { Metadata } from "next";
import { Shell } from "../../components/Shell";
import { Playground } from "../../views/Playground";

export const metadata: Metadata = {
  title: "Playground · Callsift",
  description:
    "Run Callsift's fusion rules in your browser on recorded engine outputs. No sign-in, nothing uploaded.",
};

// Public and static: no session check, no API call. Everything runs in the browser.
export default function PlaygroundPage() {
  return (
    <Shell>
      <Playground />
    </Shell>
  );
}
