// Batch lifecycle business rules. Knows nothing about HTTP or SQL.
import { AppError, type BatchId } from "@callsift/core";
import type {
  AudioStorage,
  BatchRecord,
  BatchRepository,
  FileRepository,
  JobQueue,
  NewFile,
  UsageRepository,
  UsageToday,
} from "@callsift/core";
import {
  validateManifest,
  type FileEntry,
  type ManifestRow,
  type ValidationReport,
} from "@callsift/core";

export type BatchLimits = {
  maxFilesPerBatch: number;
  maxFileBytes: number;
  maxConcurrentBatches: number;
};

export class BatchService {
  constructor(
    private readonly batches: BatchRepository,
    private readonly files: FileRepository,
    private readonly storage: AudioStorage,
    private readonly usage: UsageRepository,
    private readonly queue: JobQueue,
    private readonly limits: BatchLimits,
    private readonly processingEnabled: boolean,
  ) {}

  /** Validate a manifest against the offered files and persist the plan. Nothing uploads yet. */
  async createFromManifest(input: {
    manifestName: string | null;
    rows: ManifestRow[];
    files: FileEntry[];
    processUnmatched: boolean;
  }): Promise<{ batchId: BatchId; validation: ValidationReport }> {
    if (input.files.length === 0)
      throw new AppError(400, "no_files", "No audio files in the batch");
    if (input.files.length > this.limits.maxFilesPerBatch) {
      throw new AppError(413, "too_many", `Max ${this.limits.maxFilesPerBatch} files per batch`);
    }

    const { report, accepted } = validateManifest(input.rows, input.files, {
      processUnmatched: input.processUnmatched,
      maxFileBytes: this.limits.maxFileBytes,
    });
    if (accepted.length === 0)
      throw new AppError(400, "no_accepted", "No processable files after validation");

    const newFiles: NewFile[] = accepted.map((f) => ({
      name: f.name,
      sizeBytes: f.size,
      expectedJson: f.expectedJson,
    }));
    return {
      batchId: await this.batches.create({ manifestName: input.manifestName, files: newFiles }),
      validation: report,
    };
  }

  async upload(
    batchId: BatchId,
    name: string,
    body: ReadableStream | null,
    sizeBytes: number,
  ): Promise<void> {
    if (sizeBytes === 0) throw new AppError(400, "empty", "Empty upload body");
    if (sizeBytes > this.limits.maxFileBytes)
      throw new AppError(413, "too_large", "Max 100MB per file");

    const batch = await this.requireBatch(batchId);
    if (batch.status !== "created") throw new AppError(409, "conflict", "Batch already started");

    const file = await this.files.findPlanned(batchId, name);
    if (!file) throw new AppError(404, "not_found", "File not in this batch's accepted list");
    // Store the bytes FIRST: a row marked "uploaded" whose object is missing becomes a
    // permanent per-file error for something the user could simply have retried.
    await this.storage.put(file.storageKey, body);
    await this.files.markUploaded(file.id, sizeBytes);
  }

  async start(batchId: BatchId): Promise<{ workflowId: string }> {
    if (!this.processingEnabled)
      throw new AppError(503, "disabled", "Processing is temporarily disabled");

    const batch = await this.requireBatch(batchId);
    if (batch.status !== "created")
      throw new AppError(409, "conflict", `Batch already ${batch.status}`);
    if ((await this.batches.countRunning()) >= this.limits.maxConcurrentBatches) {
      throw new AppError(
        429,
        "busy",
        `${this.limits.maxConcurrentBatches} batches already processing; wait for one to finish`,
      );
    }
    // Atomic claim — two concurrent starts must not both spawn a job.
    if (!(await this.batches.claimForProcessing(batchId))) {
      throw new AppError(409, "conflict", "Batch already started");
    }

    await this.files.failPendingUploads(batchId);
    const workflowId = await this.queue.enqueueBatch(batchId);
    await this.batches.attachWorkflow(batchId, workflowId);
    return { workflowId };
  }

  async list() {
    return this.batches.list();
  }

  async detail(batchId: BatchId): Promise<{
    batch: BatchRecord;
    files: Awaited<ReturnType<FileRepository["listWithResults"]>>;
    usageToday: UsageToday;
  }> {
    const [batch, files, usageToday] = await Promise.all([
      this.requireBatch(batchId),
      this.files.listWithResults(batchId),
      this.usage.today(),
    ]);
    return { batch, files, usageToday };
  }

  async fileDiagnostics(batchId: BatchId, name: string) {
    const d = await this.files.findDiagnostics(batchId, name);
    if (!d) throw new AppError(404, "not_found", "No result for this file");
    return d;
  }

  /** Retention control: purge the audio and every record of the batch. */
  async remove(batchId: BatchId): Promise<{ deletedFiles: number }> {
    const batch = await this.requireBatch(batchId);
    if (batch.status === "processing")
      throw new AppError(409, "conflict", "Cannot delete while processing");
    const keys = await this.batches.remove(batchId);
    await this.storage.delete(keys);
    return { deletedFiles: keys.length };
  }

  private async requireBatch(id: BatchId): Promise<BatchRecord> {
    const batch = await this.batches.find(id);
    if (!batch) throw new AppError(404, "not_found", "No such batch");
    return batch;
  }
}
