// Drizzle schema for D1: the single source of truth for the tables. drizzle-kit
// generates the SQL migrations in ../../../drizzle from this file.
import { sql } from "drizzle-orm";
import type { BatchStatus, FileStatus } from "@callsift/core";
import { index, integer, real, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";

const now = sql`(datetime('now'))`;

export const batches = sqliteTable("batches", {
  id: text("id").primaryKey(),
  createdAt: text("created_at").notNull().default(now),
  status: text("status").$type<BatchStatus>().notNull().default("created"),
  manifestName: text("manifest_name"),
  totalFiles: integer("total_files").notNull().default(0),
  doneFiles: integer("done_files").notNull().default(0),
  errorFiles: integer("error_files").notNull().default(0),
  workflowId: text("workflow_id"),
  startedAt: text("started_at"),
  finishedAt: text("finished_at"),
  totalCostUsd: real("total_cost_usd"),
  totalAudioSec: real("total_audio_sec"),
});

export const files = sqliteTable(
  "files",
  {
    id: text("id").primaryKey(),
    batchId: text("batch_id")
      .notNull()
      .references(() => batches.id),
    name: text("name").notNull(),
    r2Key: text("r2_key").notNull(),
    sizeBytes: integer("size_bytes"),
    durationSec: real("duration_sec"),
    status: text("status").$type<FileStatus>().notNull().default("pending"),
    errorStage: text("error_stage"),
    errorMessage: text("error_message"),
    expectedJson: text("expected_json"),
    attemptCount: integer("attempt_count").notNull().default(0),
    position: integer("position").notNull().default(0),
  },
  (t) => [unique().on(t.batchId, t.name), index("idx_files_batch").on(t.batchId, t.status)],
);

export const results = sqliteTable(
  "results",
  {
    fileId: text("file_id")
      .primaryKey()
      .references(() => files.id),
    batchId: text("batch_id").notNull(),
    emotionalTone: text("emotional_tone").notNull(),
    emotionalIntensity: text("emotional_intensity").notNull(),
    backgroundNoisePresent: integer("background_noise_present").notNull(),
    backgroundNoiseType: text("background_noise_type").notNull().default(""),
    backgroundNoiseSeverity: text("background_noise_severity").notNull(),
    audioQuality: text("audio_quality").notNull(),
    speakerOverlapPresent: integer("speaker_overlap_present").notNull(),
    longSilencePresent: integer("long_silence_present").notNull(),
    confidence: real("confidence").notNull(),
    resultJson: text("result_json").notNull(),
    engine1Json: text("engine1_json"),
    engine2Json: text("engine2_json"),
    tiebreakJson: text("tiebreak_json"),
    textJson: text("text_json"),
    containerJson: text("container_json"),
    sidecarJson: text("sidecar_json"),
    notesJson: text("notes_json"),
    tiebreakUsed: integer("tiebreak_used").notNull().default(0),
    agreement: real("agreement"),
    language: text("language"),
    tWhisperMs: integer("t_whisper_ms"),
    tGeminiAudioMs: integer("t_gemini_audio_ms"),
    tTextVoteMs: integer("t_text_vote_ms"),
    tTiebreakMs: integer("t_tiebreak_ms"),
    tTotalMs: integer("t_total_ms"),
    costUsd: real("cost_usd"),
    createdAt: text("created_at").notNull().default(now),
  },
  (t) => [index("idx_results_batch").on(t.batchId)],
);

export const usage = sqliteTable("usage", {
  day: text("day").primaryKey(),
  audioSec: real("audio_sec").notNull().default(0),
  costUsd: real("cost_usd").notNull().default(0),
});

export const schema = { batches, files, results, usage };
