// The domain, shared by the API worker and the web app. Pure TypeScript:
// no platform imports, no framework, no I/O — everything here is testable in isolation.
export * from "./contract";
export * from "./types";
export * from "./ports";
export * from "./fusion";
export * from "./manifest";
export * from "./export";
export * from "./errors";
export * from "./audio";
export * from "./opus";
export * from "./bytes";
export { SidecarSignalsSchema } from "./sidecar";
