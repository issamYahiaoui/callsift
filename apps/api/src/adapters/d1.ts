// D1 adapters: the only place the database is touched. Implements the repository
// ports with Drizzle over the schema in ./db/schema.ts.
import type {
  AnalysisResult,
  BatchId,
  BatchRecord,
  BatchRepository,
  BatchStatus,
  BatchSummary,
  BudgetVerdict,
  FileDiagnostics,
  FileId,
  FileRepository,
  FileWithResult,
  NewFile,
  PlannedFile,
  SaveResultInput,
  UsageRepository,
  UsageToday,
} from "@callsift/core";
import { friendlyError } from "@callsift/core";
import { and, asc, count, desc, eq, inArray, notInArray, ne, sql } from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { ulid } from "ulid";
import { batches, files, results, usage } from "./db/schema";

type Db = DrizzleD1Database;

/** ULIDs are lexicographically sortable by creation time — ids order like timestamps. */
const newId = (prefix: string) => `${prefix}_${ulid()}`;

const today = () => new Date().toISOString().slice(0, 10);
const nowSql = sql`datetime('now')`;

/** Counts are always DERIVED from file rows — concurrent steps and retries can't skew them. */
const doneCount = sql<number>`COALESCE(SUM(CASE WHEN ${files.status} = 'done' THEN 1 ELSE 0 END), 0)`;
const issueCount = sql<number>`COALESCE(SUM(CASE WHEN ${files.status} IN ('error','skipped') THEN 1 ELSE 0 END), 0)`;

const batchColumns = {
  id: batches.id,
  createdAt: batches.createdAt,
  status: batches.status,
  manifestName: batches.manifestName,
  totalFiles: batches.totalFiles,
  doneFiles: doneCount,
  errorFiles: issueCount,
  startedAt: batches.startedAt,
  finishedAt: batches.finishedAt,
  totalCostUsd: batches.totalCostUsd,
  totalAudioSec: batches.totalAudioSec,
};

export class D1BatchRepository implements BatchRepository {
  private readonly db: Db;
  constructor(d1: D1Database) {
    this.db = drizzle(d1);
  }

  async create({
    manifestName,
    files: planned,
  }: {
    manifestName: string | null;
    files: NewFile[];
  }): Promise<BatchId> {
    const id = newId("b");
    const fileRows = planned.map((f, i) => ({
      id: newId("f"),
      batchId: id,
      name: f.name,
      r2Key: `batches/${id}/${f.name}`,
      sizeBytes: f.sizeBytes,
      status: "pending" as const,
      expectedJson: f.expectedJson,
      position: i,
    }));
    await this.db.batch([
      this.db
        .insert(batches)
        .values({ id, status: "created", manifestName, totalFiles: planned.length }),
      ...fileRows.map((row) => this.db.insert(files).values(row)),
    ]);
    return id;
  }

  async find(id: BatchId): Promise<BatchRecord | null> {
    const [row] = await this.db
      .select(batchColumns)
      .from(batches)
      .leftJoin(files, eq(files.batchId, batches.id))
      .where(eq(batches.id, id))
      .groupBy(batches.id);
    return row ?? null;
  }

  async list(limit = 50): Promise<BatchSummary[]> {
    return this.db
      .select(batchColumns)
      .from(batches)
      .leftJoin(files, eq(files.batchId, batches.id))
      .groupBy(batches.id)
      .orderBy(desc(batches.createdAt))
      .limit(limit);
  }

  /** Conditional update = two concurrent starts cannot both win. */
  async claimForProcessing(id: BatchId): Promise<boolean> {
    const r = await this.db
      .update(batches)
      .set({ status: "processing", startedAt: nowSql })
      .where(and(eq(batches.id, id), eq(batches.status, "created")));
    return r.meta.changes > 0;
  }

  async attachWorkflow(id: BatchId, workflowId: string): Promise<void> {
    await this.db.update(batches).set({ workflowId }).where(eq(batches.id, id));
  }

  async countRunning(): Promise<number> {
    return this.db.$count(batches, eq(batches.status, "processing"));
  }

  async countTiebreaks(id: BatchId): Promise<number> {
    return this.db.$count(results, and(eq(results.batchId, id), eq(results.tiebreakUsed, 1)));
  }

  async finalize(id: BatchId): Promise<BatchStatus> {
    const [agg] = await this.db
      .select({
        done: doneCount,
        issues: issueCount,
        total: count(),
        sec: sql<number>`COALESCE(SUM(${files.durationSec}), 0)`,
      })
      .from(files)
      .where(eq(files.batchId, id));
    const [spend] = await this.db
      .select({ cost: sql<number>`COALESCE(SUM(${results.costUsd}), 0)` })
      .from(results)
      .where(eq(results.batchId, id));
    const done = agg?.done ?? 0;
    const issues = agg?.issues ?? 0;
    // Anything still pending/uploaded/processing is an unfinished file, not an invisible
    // one: counting it as an issue keeps done + issues == total_files an invariant.
    const stranded = Math.max(0, (agg?.total ?? 0) - done - issues);
    const status: BatchStatus =
      stranded + issues === 0 ? "done" : done > 0 ? "done_with_errors" : "failed";
    await this.db
      .update(batches)
      .set({
        status,
        finishedAt: nowSql,
        doneFiles: done,
        errorFiles: issues + stranded,
        totalCostUsd: spend?.cost ?? 0,
        totalAudioSec: agg?.sec ?? 0,
      })
      .where(eq(batches.id, id));
    return status;
  }

  async remove(id: BatchId): Promise<string[]> {
    const keys = await this.db
      .select({ key: files.r2Key })
      .from(files)
      .where(eq(files.batchId, id));
    await this.db.batch([
      this.db.delete(results).where(eq(results.batchId, id)),
      this.db.delete(files).where(eq(files.batchId, id)),
      this.db.delete(batches).where(eq(batches.id, id)),
    ]);
    return keys.map((k) => k.key);
  }
}

export class D1FileRepository implements FileRepository {
  private readonly db: Db;
  constructor(d1: D1Database) {
    this.db = drizzle(d1);
  }

  async listUploaded(batchId: BatchId): Promise<PlannedFile[]> {
    return this.db
      .select({ id: files.id, name: files.name, storageKey: files.r2Key })
      .from(files)
      .where(and(eq(files.batchId, batchId), eq(files.status, "uploaded")))
      .orderBy(asc(files.position));
  }

  async listWithResults(batchId: BatchId): Promise<FileWithResult[]> {
    const rows = await this.db
      .select({
        name: files.name,
        status: files.status,
        errorStage: files.errorStage,
        errorMessage: files.errorMessage,
        durationSec: files.durationSec,
        position: files.position,
        expectedJson: files.expectedJson,
        resultJson: results.resultJson,
        tiebreakUsed: results.tiebreakUsed,
        totalMs: results.tTotalMs,
        costUsd: results.costUsd,
        notesJson: results.notesJson,
      })
      .from(files)
      .leftJoin(results, eq(results.fileId, files.id))
      .where(eq(files.batchId, batchId))
      .orderBy(asc(files.position));
    return rows.map((r) => ({
      name: r.name,
      status: r.status,
      errorStage: r.errorStage,
      errorMessage: r.errorMessage ? friendlyError(r.errorMessage) : null,
      durationSec: r.durationSec,
      position: r.position,
      result: r.resultJson ? (JSON.parse(r.resultJson) as AnalysisResult) : null,
      expected: r.expectedJson ? JSON.parse(r.expectedJson) : null,
      totalMs: r.totalMs,
      costUsd: r.costUsd,
      tiebreakUsed: r.tiebreakUsed === 1,
      notes: (parse(r.notesJson) as string[] | null) ?? [],
    }));
  }

  async findPlanned(batchId: BatchId, name: string): Promise<PlannedFile | null> {
    const [f] = await this.db
      .select({ id: files.id, storageKey: files.r2Key })
      .from(files)
      .where(and(eq(files.batchId, batchId), eq(files.name, name)));
    return f ? { id: f.id, name, storageKey: f.storageKey } : null;
  }

  async markUploaded(id: FileId, sizeBytes: number): Promise<void> {
    await this.db.update(files).set({ status: "uploaded", sizeBytes }).where(eq(files.id, id));
  }

  async markProcessing(id: FileId): Promise<number> {
    const [r] = await this.db
      .update(files)
      .set({ status: "processing", attemptCount: sql`${files.attemptCount} + 1` })
      .where(eq(files.id, id))
      .returning({ attempts: files.attemptCount });
    return r?.attempts ?? 1;
  }

  async markDone(id: FileId, durationSec: number): Promise<void> {
    await this.db.update(files).set({ status: "done", durationSec }).where(eq(files.id, id));
  }

  /** Never demotes a completed or budget-skipped file. */
  async markError(id: FileId, stage: string, message: string): Promise<void> {
    await this.db
      .update(files)
      .set({ status: "error", errorStage: stage, errorMessage: message.slice(0, 500) })
      .where(and(eq(files.id, id), notInArray(files.status, ["done", "skipped"])));
  }

  async markSkipped(id: FileId, reason: string): Promise<void> {
    await this.db
      .update(files)
      .set({ status: "skipped", errorStage: "budget", errorMessage: reason })
      .where(and(eq(files.id, id), ne(files.status, "done")));
  }

  async failPendingUploads(batchId: BatchId): Promise<void> {
    await this.db
      .update(files)
      .set({ status: "error", errorStage: "upload", errorMessage: "file was never uploaded" })
      .where(and(eq(files.batchId, batchId), inArray(files.status, ["pending"])));
  }

  /** Upsert keyed on file_id → step retries stay idempotent. */
  async saveResult(x: SaveResultInput): Promise<void> {
    const r = x.result;
    const row = {
      fileId: x.fileId,
      batchId: x.batchId,
      emotionalTone: r.emotional_tone,
      emotionalIntensity: r.emotional_intensity,
      backgroundNoisePresent: r.background_noise_present ? 1 : 0,
      backgroundNoiseType: r.background_noise_type,
      backgroundNoiseSeverity: r.background_noise_severity,
      audioQuality: r.audio_quality,
      speakerOverlapPresent: r.speaker_overlap_present ? 1 : 0,
      longSilencePresent: r.long_silence_present ? 1 : 0,
      confidence: r.confidence,
      resultJson: x.resultJson,
      engine1Json: JSON.stringify(x.engines.audio ?? null).slice(0, 20000),
      engine2Json: JSON.stringify(x.engines.acoustic ?? null).slice(0, 20000),
      tiebreakJson: x.engines.tiebreak ? JSON.stringify(x.engines.tiebreak).slice(0, 20000) : null,
      textJson: JSON.stringify(x.engines.text ?? null).slice(0, 8000),
      containerJson: x.engines.container ? JSON.stringify(x.engines.container) : null,
      sidecarJson: x.engines.sidecar ? JSON.stringify(x.engines.sidecar).slice(0, 20000) : null,
      notesJson: JSON.stringify(x.notes).slice(0, 4000),
      tiebreakUsed: x.tiebreakUsed ? 1 : 0,
      agreement: x.agreement,
      language: x.language,
      tWhisperMs: x.timings.whisperMs,
      tGeminiAudioMs: x.timings.geminiAudioMs,
      tTextVoteMs: x.timings.textVoteMs,
      tTiebreakMs: x.timings.tiebreakMs,
      tTotalMs: x.timings.totalMs,
      costUsd: x.costUsd,
    };
    const { fileId: _key, ...update } = row;
    await this.db
      .insert(results)
      .values(row)
      .onConflictDoUpdate({ target: results.fileId, set: update });
  }

  async findDiagnostics(batchId: BatchId, name: string): Promise<FileDiagnostics | null> {
    const [r] = await this.db
      .select({
        engine1Json: results.engine1Json,
        engine2Json: results.engine2Json,
        tiebreakJson: results.tiebreakJson,
        textJson: results.textJson,
        containerJson: results.containerJson,
        sidecarJson: results.sidecarJson,
        notesJson: results.notesJson,
        agreement: results.agreement,
        tiebreakUsed: results.tiebreakUsed,
        tWhisperMs: results.tWhisperMs,
        tGeminiAudioMs: results.tGeminiAudioMs,
        tTextVoteMs: results.tTextVoteMs,
        tTiebreakMs: results.tTiebreakMs,
        tTotalMs: results.tTotalMs,
        costUsd: results.costUsd,
      })
      .from(files)
      .innerJoin(results, eq(results.fileId, files.id))
      .where(and(eq(files.batchId, batchId), eq(files.name, name)));
    if (!r) return null;
    return {
      engines: {
        audio: parse(r.engine1Json),
        acoustic: parse(r.engine2Json),
        text: parse(r.textJson),
        tiebreak: parse(r.tiebreakJson),
        container: parse(r.containerJson),
        sidecar: parse(r.sidecarJson),
      },
      notes: (parse(r.notesJson) as string[] | null) ?? [],
      agreement: r.agreement,
      tiebreakUsed: r.tiebreakUsed === 1,
      timings: {
        whisperMs: r.tWhisperMs,
        geminiAudioMs: r.tGeminiAudioMs,
        textVoteMs: r.tTextVoteMs,
        tiebreakMs: r.tTiebreakMs,
        totalMs: r.tTotalMs ?? 0,
      },
      costUsd: r.costUsd,
    };
  }
}

const parse = (s: string | null): unknown => {
  if (s === null) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
};

export class D1UsageRepository implements UsageRepository {
  private readonly db: Db;
  constructor(
    d1: D1Database,
    private readonly caps: { dailyMin: number; totalMin: number },
  ) {
    this.db = drizzle(d1);
  }

  async check(estimatedSec: number): Promise<BudgetVerdict> {
    const [r] = await this.db
      .select({
        daySec: sql<number>`COALESCE(SUM(CASE WHEN ${usage.day} = ${today()} THEN ${usage.audioSec} ELSE 0 END), 0)`,
        allSec: sql<number>`COALESCE(SUM(${usage.audioSec}), 0)`,
      })
      .from(usage);
    const dayMin = (r?.daySec ?? 0) / 60;
    const totalMin = (r?.allSec ?? 0) / 60;
    const addMin = estimatedSec / 60;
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
      .insert(usage)
      .values({ day: today(), audioSec, costUsd })
      .onConflictDoUpdate({
        target: usage.day,
        set: {
          audioSec: sql`${usage.audioSec} + excluded.audio_sec`,
          costUsd: sql`${usage.costUsd} + excluded.cost_usd`,
        },
      });
  }

  async today(): Promise<UsageToday> {
    const [u] = await this.db
      .select({ sec: usage.audioSec, usd: usage.costUsd })
      .from(usage)
      .where(eq(usage.day, today()));
    return {
      audioMin: Math.round(((u?.sec ?? 0) / 60) * 10) / 10,
      costUsd: Math.round((u?.usd ?? 0) * 1000) / 1000,
      dailyCapMin: this.caps.dailyMin,
    };
  }
}
