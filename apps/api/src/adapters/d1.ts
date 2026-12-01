// D1 adapters: the ONLY place SQL exists. Implements the repository ports.
import type {
  BatchRecord,
  BatchRepository,
  BatchStatus,
  BatchSummary,
  BudgetVerdict,
  FileDiagnostics,
  FileRepository,
  FileWithResult,
  NewFile,
  PlannedFile,
  SaveResultInput,
  UsageRepository,
  UsageToday,
} from "@callsift/core";
import type { AnalysisResult, BatchId, FileId } from "@callsift/core";
import { ulid } from "ulid";
import { friendlyError } from "@callsift/core";

/** ULIDs are lexicographically sortable by creation time — ids order like timestamps. */
const newId = (prefix: string) => `${prefix}_${ulid()}`;

const today = () => new Date().toISOString().slice(0, 10);

/** Counts are always DERIVED from file rows — concurrent steps and retries can't skew them. */
const COUNT_SQL = `SUM(CASE WHEN f.status = 'done' THEN 1 ELSE 0 END) AS done_files,
                   SUM(CASE WHEN f.status IN ('error','skipped') THEN 1 ELSE 0 END) AS error_files`;

type BatchRow = {
  id: string;
  created_at: string;
  status: BatchStatus;
  manifest_name: string | null;
  total_files: number;
  done_files: number;
  error_files: number;
  started_at: string | null;
  finished_at: string | null;
  total_cost_usd: number | null;
  total_audio_sec: number | null;
};

const toBatch = (r: BatchRow): BatchRecord => ({
  id: r.id,
  createdAt: r.created_at,
  status: r.status,
  manifestName: r.manifest_name,
  totalFiles: r.total_files,
  doneFiles: r.done_files ?? 0,
  errorFiles: r.error_files ?? 0,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
  totalCostUsd: r.total_cost_usd,
  totalAudioSec: r.total_audio_sec,
});

export class D1BatchRepository implements BatchRepository {
  constructor(private readonly db: D1Database) {}

  async create({
    manifestName,
    files,
  }: {
    manifestName: string | null;
    files: NewFile[];
  }): Promise<BatchId> {
    const id = newId("b");
    await this.db.batch([
      this.db
        .prepare(
          "INSERT INTO batches (id, status, manifest_name, total_files) VALUES (?, 'created', ?, ?)",
        )
        .bind(id, manifestName, files.length),
      ...files.map((f, i) =>
        this.db
          .prepare(
            `INSERT INTO files (id, batch_id, name, r2_key, size_bytes, status, expected_json, position)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
          )
          .bind(newId("f"), id, f.name, `batches/${id}/${f.name}`, f.sizeBytes, f.expectedJson, i),
      ),
    ]);
    return id;
  }

  async find(id: BatchId): Promise<BatchRecord | null> {
    const row = await this.db
      .prepare(
        `SELECT b.*, ${COUNT_SQL} FROM batches b LEFT JOIN files f ON f.batch_id = b.id
       WHERE b.id = ? GROUP BY b.id`,
      )
      .bind(id)
      .first<BatchRow>();
    return row ? toBatch(row) : null;
  }

  async list(limit = 50): Promise<BatchSummary[]> {
    const res = await this.db
      .prepare(
        `SELECT b.*, ${COUNT_SQL} FROM batches b LEFT JOIN files f ON f.batch_id = b.id
       GROUP BY b.id ORDER BY b.created_at DESC LIMIT ?`,
      )
      .bind(limit)
      .all<BatchRow>();
    return res.results.map(toBatch);
  }

  /** Conditional update = two concurrent starts cannot both win. */
  async claimForProcessing(id: BatchId): Promise<boolean> {
    const r = await this.db
      .prepare(
        "UPDATE batches SET status = 'processing', started_at = datetime('now') WHERE id = ? AND status = 'created'",
      )
      .bind(id)
      .run();
    return r.meta.changes > 0;
  }

  async attachWorkflow(id: BatchId, workflowId: string): Promise<void> {
    await this.db
      .prepare("UPDATE batches SET workflow_id = ? WHERE id = ?")
      .bind(workflowId, id)
      .run();
  }

  async countRunning(): Promise<number> {
    const r = await this.db
      .prepare("SELECT COUNT(*) AS n FROM batches WHERE status = 'processing'")
      .first<{ n: number }>();
    return r?.n ?? 0;
  }

  async countTiebreaks(id: BatchId): Promise<number> {
    const r = await this.db
      .prepare("SELECT COUNT(*) AS n FROM results WHERE batch_id = ? AND tiebreak_used = 1")
      .bind(id)
      .first<{ n: number }>();
    return r?.n ?? 0;
  }

  async finalize(id: BatchId): Promise<BatchStatus> {
    const agg = await this.db
      .prepare(
        `SELECT SUM(CASE WHEN f.status = 'done' THEN 1 ELSE 0 END) AS done,
              SUM(CASE WHEN f.status IN ('error','skipped') THEN 1 ELSE 0 END) AS issues,
              COUNT(*) AS total,
              COALESCE(SUM(f.duration_sec), 0) AS sec,
              (SELECT COALESCE(SUM(cost_usd), 0) FROM results WHERE batch_id = ?) AS cost
       FROM files f WHERE f.batch_id = ?`,
      )
      .bind(id, id)
      .first<{ done: number; issues: number; total: number; sec: number; cost: number }>();
    const done = agg?.done ?? 0,
      issues = agg?.issues ?? 0,
      total = agg?.total ?? 0;
    // Anything still pending/uploaded/processing is an unfinished file, not an invisible
    // one: counting it as an issue keeps done + issues == total_files an invariant.
    const stranded = Math.max(0, total - done - issues);
    const status: BatchStatus =
      stranded + issues === 0 ? "done" : done > 0 ? "done_with_errors" : "failed";
    await this.db
      .prepare(
        `UPDATE batches SET status = ?, finished_at = datetime('now'), done_files = ?, error_files = ?,
       total_cost_usd = ?, total_audio_sec = ? WHERE id = ?`,
      )
      .bind(status, done, issues + stranded, agg?.cost ?? 0, agg?.sec ?? 0, id)
      .run();
    return status;
  }

  async remove(id: BatchId): Promise<string[]> {
    const keys = await this.db
      .prepare("SELECT r2_key FROM files WHERE batch_id = ?")
      .bind(id)
      .all<{ r2_key: string }>();
    await this.db.batch([
      this.db.prepare("DELETE FROM results WHERE batch_id = ?").bind(id),
      this.db.prepare("DELETE FROM files WHERE batch_id = ?").bind(id),
      this.db.prepare("DELETE FROM batches WHERE id = ?").bind(id),
    ]);
    return keys.results.map((k) => k.r2_key);
  }
}

export class D1FileRepository implements FileRepository {
  constructor(private readonly db: D1Database) {}

  async listUploaded(batchId: BatchId): Promise<PlannedFile[]> {
    const res = await this.db
      .prepare(
        "SELECT id, name, r2_key FROM files WHERE batch_id = ? AND status = 'uploaded' ORDER BY position",
      )
      .bind(batchId)
      .all<{ id: string; name: string; r2_key: string }>();
    return res.results.map((r) => ({ id: r.id, name: r.name, storageKey: r.r2_key }));
  }

  async listWithResults(batchId: BatchId): Promise<FileWithResult[]> {
    const res = await this.db
      .prepare(
        `SELECT f.name, f.status, f.error_stage, f.error_message, f.duration_sec, f.position, f.expected_json,
              r.result_json, r.tiebreak_used, r.t_total_ms, r.cost_usd
       FROM files f LEFT JOIN results r ON r.file_id = f.id
       WHERE f.batch_id = ? ORDER BY f.position`,
      )
      .bind(batchId)
      .all<Record<string, string | number | null>>();
    return res.results.map((r) => ({
      name: String(r.name),
      status: r.status as FileWithResult["status"],
      errorStage: (r.error_stage as string) ?? null,
      errorMessage: r.error_message ? friendlyError(String(r.error_message)) : null,
      durationSec: r.duration_sec as number | null,
      position: Number(r.position),
      result: r.result_json ? (JSON.parse(String(r.result_json)) as AnalysisResult) : null,
      expected: r.expected_json ? JSON.parse(String(r.expected_json)) : null,
      totalMs: r.t_total_ms as number | null,
      costUsd: r.cost_usd as number | null,
      tiebreakUsed: r.tiebreak_used === 1,
    }));
  }

  async findPlanned(batchId: BatchId, name: string): Promise<PlannedFile | null> {
    const f = await this.db
      .prepare("SELECT id, r2_key FROM files WHERE batch_id = ? AND name = ?")
      .bind(batchId, name)
      .first<{ id: string; r2_key: string }>();
    return f ? { id: f.id, name, storageKey: f.r2_key } : null;
  }

  async markUploaded(id: FileId, sizeBytes: number): Promise<void> {
    await this.db
      .prepare("UPDATE files SET status = 'uploaded', size_bytes = ? WHERE id = ?")
      .bind(sizeBytes, id)
      .run();
  }

  async markProcessing(id: FileId): Promise<number> {
    const r = await this.db
      .prepare(
        "UPDATE files SET status = 'processing', attempt_count = attempt_count + 1 WHERE id = ? RETURNING attempt_count",
      )
      .bind(id)
      .first<{ attempt_count: number }>();
    return r?.attempt_count ?? 1;
  }

  async markDone(id: FileId, durationSec: number): Promise<void> {
    await this.db
      .prepare("UPDATE files SET status = 'done', duration_sec = ? WHERE id = ?")
      .bind(durationSec, id)
      .run();
  }

  /** Never demotes a completed or budget-skipped file. */
  async markError(id: FileId, stage: string, message: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE files SET status = 'error', error_stage = ?, error_message = ? WHERE id = ? AND status NOT IN ('done','skipped')",
      )
      .bind(stage, message.slice(0, 500), id)
      .run();
  }

  async markSkipped(id: FileId, reason: string): Promise<void> {
    await this.db
      .prepare(
        "UPDATE files SET status = 'skipped', error_stage = 'budget', error_message = ? WHERE id = ? AND status != 'done'",
      )
      .bind(reason, id)
      .run();
  }

  async failPendingUploads(batchId: BatchId): Promise<void> {
    await this.db
      .prepare(
        `UPDATE files SET status = 'error', error_stage = 'upload', error_message = 'file was never uploaded'
       WHERE batch_id = ? AND status = 'pending'`,
      )
      .bind(batchId)
      .run();
  }

  /** INSERT OR REPLACE keyed on file_id → step retries stay idempotent. */
  async saveResult(x: SaveResultInput): Promise<void> {
    const r = x.result;
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO results
       (file_id, batch_id, emotional_tone, emotional_intensity, background_noise_present, background_noise_type,
        background_noise_severity, audio_quality, speaker_overlap_present, long_silence_present, confidence,
        result_json, engine1_json, engine2_json, tiebreak_json, text_json, container_json, sidecar_json, notes_json, tiebreak_used, agreement, language,
        t_whisper_ms, t_gemini_audio_ms, t_text_vote_ms, t_tiebreak_ms, t_total_ms, cost_usd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        x.fileId,
        x.batchId,
        r.emotional_tone,
        r.emotional_intensity,
        r.background_noise_present ? 1 : 0,
        r.background_noise_type,
        r.background_noise_severity,
        r.audio_quality,
        r.speaker_overlap_present ? 1 : 0,
        r.long_silence_present ? 1 : 0,
        r.confidence,
        x.resultJson,
        JSON.stringify(x.engines.audio ?? null).slice(0, 20000),
        JSON.stringify(x.engines.acoustic ?? null).slice(0, 20000),
        x.engines.tiebreak ? JSON.stringify(x.engines.tiebreak).slice(0, 20000) : null,
        JSON.stringify(x.engines.text ?? null).slice(0, 8000),
        x.engines.container ? JSON.stringify(x.engines.container) : null,
        x.engines.sidecar ? JSON.stringify(x.engines.sidecar).slice(0, 20000) : null,
        JSON.stringify(x.notes).slice(0, 4000),
        x.tiebreakUsed ? 1 : 0,
        x.agreement,
        x.language,
        x.timings.whisperMs,
        x.timings.geminiAudioMs,
        x.timings.textVoteMs,
        x.timings.tiebreakMs,
        x.timings.totalMs,
        x.costUsd,
      )
      .run();
  }

  async findDiagnostics(batchId: BatchId, name: string): Promise<FileDiagnostics | null> {
    const r = await this.db
      .prepare(
        `SELECT r.engine1_json, r.engine2_json, r.tiebreak_json, r.text_json, r.container_json, r.sidecar_json, r.notes_json, r.agreement, r.tiebreak_used,
              r.t_whisper_ms, r.t_gemini_audio_ms, r.t_text_vote_ms, r.t_tiebreak_ms, r.t_total_ms, r.cost_usd
       FROM files f JOIN results r ON r.file_id = f.id WHERE f.batch_id = ? AND f.name = ?`,
      )
      .bind(batchId, name)
      .first<Record<string, string | number | null>>();
    if (!r) return null;
    return {
      engines: {
        audio: parse(r.engine1_json),
        acoustic: parse(r.engine2_json),
        text: parse(r.text_json),
        tiebreak: parse(r.tiebreak_json),
        container: parse(r.container_json),
        sidecar: parse(r.sidecar_json),
      },
      notes: (parse(r.notes_json) as string[] | null) ?? [],
      agreement: r.agreement as number | null,
      tiebreakUsed: r.tiebreak_used === 1,
      timings: {
        whisperMs: r.t_whisper_ms as number | null,
        geminiAudioMs: r.t_gemini_audio_ms as number | null,
        textVoteMs: r.t_text_vote_ms as number | null,
        tiebreakMs: r.t_tiebreak_ms as number | null,
        totalMs: Number(r.t_total_ms ?? 0),
      },
      costUsd: r.cost_usd as number | null,
    };
  }
}

const parse = (s: string | number | null) => {
  if (typeof s !== "string") return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

export class D1UsageRepository implements UsageRepository {
  constructor(
    private readonly db: D1Database,
    private readonly caps: { dailyMin: number; totalMin: number },
  ) {}

  async check(estimatedSec: number): Promise<BudgetVerdict> {
    const r = await this.db
      .prepare(
        "SELECT (SELECT COALESCE(audio_sec,0) FROM usage WHERE day = ?) AS day_sec, COALESCE(SUM(audio_sec),0) AS all_sec FROM usage",
      )
      .bind(today())
      .first<{ day_sec: number; all_sec: number }>();
    const dayMin = (r?.day_sec ?? 0) / 60,
      totalMin = (r?.all_sec ?? 0) / 60,
      addMin = estimatedSec / 60;
    if (dayMin + addMin > this.caps.dailyMin) {
      return {
        allowed: false,
        reason: `daily processing budget reached (${Math.round(dayMin)}/${this.caps.dailyMin} min)`,
      };
    }
    if (totalMin + addMin > this.caps.totalMin) {
      return {
        allowed: false,
        reason: `total processing budget reached (${Math.round(totalMin)}/${this.caps.totalMin} min)`,
      };
    }
    return { allowed: true };
  }

  async record(audioSec: number, costUsd: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO usage (day, audio_sec, cost_usd) VALUES (?, ?, ?)
       ON CONFLICT(day) DO UPDATE SET audio_sec = audio_sec + excluded.audio_sec, cost_usd = cost_usd + excluded.cost_usd`,
      )
      .bind(today(), audioSec, costUsd)
      .run();
  }

  async today(): Promise<UsageToday> {
    const u = await this.db
      .prepare(
        "SELECT COALESCE(audio_sec,0) AS sec, COALESCE(cost_usd,0) AS usd FROM usage WHERE day = ?",
      )
      .bind(today())
      .first<{ sec: number; usd: number }>();
    return {
      audioMin: Math.round(((u?.sec ?? 0) / 60) * 10) / 10,
      costUsd: Math.round((u?.usd ?? 0) * 1000) / 1000,
      dailyCapMin: this.caps.dailyMin,
    };
  }
}
