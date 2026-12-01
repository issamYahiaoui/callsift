// Acoustic-sidecar adapter: POSTs the clip to the container and returns the
// measurements as an EngineOutcome. Implements AnalysisEngine<SidecarSignals>.
//
// Narrow dependency by design: this takes the Durable Object NAMESPACE, not Env
// — same rule as `gemini` (an API key) and `whisper` (an inference binding).
//
// The audio goes Worker -> Durable Object -> container over Cloudflare's private
// network. It never reaches a third party, which is the reason DNSMOS/YAMNet/OSD
// run here instead of at a hosted MOS or SER vendor (docs/design.md).
//
// This engine is NEVER a correctness dependency. Every failure path — container
// cold-start failure, timeout, 4xx, malformed JSON — returns ok:false, and the
// clip completes on Whisper + Gemini exactly as it does today.
import type { AnalysisEngine, EngineInput, EngineOutcome, SidecarSignals } from "@callsift/core";
import { SidecarSignalsSchema } from "@callsift/core";

/**
 * Cloudflare Containers vCPU rate, $0.000020 per vCPU-second.
 * https://developers.cloudflare.com/containers/pricing/ (fetched 2026-09-11)
 */
const USD_PER_VCPU_SEC = 0.00002;

/**
 * A container start is 1-3 s and a 3-minute clip measured ~10 vCPU-s, which on a
 * fractional-vCPU instance is tens of seconds of wall time. 45 s covers that
 * with headroom; past it the signals are not worth the latency they cost.
 */
const DEFAULT_TIMEOUT_MS = 45_000;

/** Only the DO-namespace surface this adapter uses — no @cloudflare/containers import. */
type SidecarNamespace = {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): { fetch(input: RequestInfo, init?: RequestInit): Promise<Response> };
};

export class ContainerSidecarEngine implements AnalysisEngine<SidecarSignals> {
  readonly name = "acoustic-sidecar";

  constructor(
    private readonly ns: SidecarNamespace,
    /**
     * Size of the warm instance pool. The Workflow runs `workflowChunk` files
     * concurrently and the container analyses one clip at a time, so a pool
     * smaller than that chunk serialises the batch; a larger one just pays more
     * idle instance-seconds.
     */
    private readonly instances = 1,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
    private readonly wantSer = false,
  ) {}

  async run({ bytes, mimeType }: EngineInput): Promise<EngineOutcome<SidecarSignals>> {
    const started = Date.now();
    try {
      // Spread across a small fixed pool of named instances. Named (not random
      // per clip) because every distinct name is a distinct container, and a
      // container per file would pay a cold start per file.
      const slot = this.instances > 1 ? Math.floor(Math.random() * this.instances) : 0;
      const stub = this.ns.get(this.ns.idFromName(`acoustic-sidecar-${slot}`));

      const res = await stub.fetch(`http://sidecar/analyze${this.wantSer ? "?ser=1" : ""}`, {
        method: "POST",
        headers: { "Content-Type": mimeType || "application/octet-stream" },
        body: bytes,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      const text = await res.text();
      if (!res.ok) {
        const detail = safeMessage(text) ?? text.slice(0, 200);
        return this.failed(`sidecar ${res.status}: ${detail}`, started);
      }

      const parsed = SidecarSignalsSchema.safeParse(JSON.parse(text));
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return this.failed(
          `sidecar: invalid response at ${issue?.path.join(".") || "root"}: ${issue?.message}`,
          started,
        );
      }
      const data = parsed.data;

      const costUsd = (data.cpuMs / 1000) * USD_PER_VCPU_SEC;
      return {
        ok: true,
        data,
        ms: Date.now() - started,
        costUsd,
        meta: {
          // ESTIMATE. Active CPU is only part of a Container bill: memory and
          // disk are charged per second of wall time on the instance type's
          // PROVISIONED size, and the idle tail before sleepAfter is charged
          // too. Neither is visible from inside the Worker, so this number is a
          // floor on the true cost, not the invoice.
          costBasis:
            "estimate: cpuMs x $0.000020/vCPU-s (Cloudflare Containers active CPU); excludes provisioned memory/disk seconds and the idle tail",
          cpuMs: data.cpuMs,
          stageCpuMs: data.stageCpuMs,
          instance: slot,
        },
      };
    } catch (e) {
      const msg = String(e);
      const timedOut = msg.includes("TimeoutError") || msg.includes("aborted");
      return this.failed(
        `sidecar: ${timedOut ? `timed out after ${this.timeoutMs}ms` : msg.slice(0, 200)}`,
        started,
      );
    }
  }

  private failed(error: string, started: number): EngineOutcome<SidecarSignals> {
    // costUsd 0: a failed container run still burns CPU, but nothing reports how
    // much, and inventing a number would corrupt the batch cost total.
    return { ok: false, error, ms: Date.now() - started, costUsd: 0 };
  }
}

function safeMessage(text: string): string | null {
  try {
    const body = JSON.parse(text) as { error?: unknown };
    return typeof body.error === "string" ? body.error.slice(0, 200) : null;
  } catch {
    return null;
  }
}
