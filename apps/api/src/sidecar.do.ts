// The Durable Object that owns one acoustic-sidecar container instance.
// Platform glue only — no analysis logic lives here (that is apps/api/sidecar/,
// the Python service) and no fusion logic (that is packages/core/src/fusion.ts).
import { Container } from "@cloudflare/containers";
import type { Env } from "./container";
import { errorFields, log } from "./log";

export class AcousticSidecar extends Container<Env> {
  /** The port the sidecar (callsift_sidecar/server.py) listens on. */
  override defaultPort = 8080;

  /**
   * Memory and disk bill for every second the instance is AWAKE, on the
   * instance type's provisioned size — not on what the process actually uses.
   * The platform default is 10 minutes, which would bill ~600 idle
   * instance-seconds after a single clip; 60 s keeps a batch warm between
   * files while making a one-off clip's idle tail small.
   */
  override sleepAfter = "60s";

  /** Stage 2 stays off unless the Worker's own SIDECAR_SER flag is on. */
  override envVars = { SIDECAR_SER: this.env.SIDECAR_SER === "true" ? "1" : "0" };

  override onError(error: unknown): unknown {
    // Never rethrow into the Worker: a container that will not start must
    // degrade to null signals, not fail the clip.
    log("error", "acoustic sidecar container error", errorFields(error));
    return new Response(JSON.stringify({ error: `container: ${String(error).slice(0, 200)}` }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }
}
