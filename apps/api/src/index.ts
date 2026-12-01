// Worker entry: the HTTP app plus the classes wrangler binds by name.
import app from "./app";

export { BatchWorkflow } from "./workflow";
// The container-backed Durable Object. Exported unconditionally because wrangler
// resolves the class at deploy time; whether it is ever INSTANTIATED is decided
// by the ACOUSTIC_SIDECAR flag in the composition root.
export { AcousticSidecar } from "./sidecar.do";

export default app;
