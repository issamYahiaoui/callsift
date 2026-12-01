CREATE TABLE `batches` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	`status` text DEFAULT 'created' NOT NULL,
	`manifest_name` text,
	`total_files` integer DEFAULT 0 NOT NULL,
	`done_files` integer DEFAULT 0 NOT NULL,
	`error_files` integer DEFAULT 0 NOT NULL,
	`workflow_id` text,
	`started_at` text,
	`finished_at` text,
	`total_cost_usd` real,
	`total_audio_sec` real
);
--> statement-breakpoint
CREATE TABLE `files` (
	`id` text PRIMARY KEY NOT NULL,
	`batch_id` text NOT NULL,
	`name` text NOT NULL,
	`r2_key` text NOT NULL,
	`size_bytes` integer,
	`duration_sec` real,
	`status` text DEFAULT 'pending' NOT NULL,
	`error_stage` text,
	`error_message` text,
	`expected_json` text,
	`attempt_count` integer DEFAULT 0 NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`batch_id`) REFERENCES `batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_files_batch` ON `files` (`batch_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `files_batch_id_name_unique` ON `files` (`batch_id`,`name`);--> statement-breakpoint
CREATE TABLE `results` (
	`file_id` text PRIMARY KEY NOT NULL,
	`batch_id` text NOT NULL,
	`emotional_tone` text NOT NULL,
	`emotional_intensity` text NOT NULL,
	`background_noise_present` integer NOT NULL,
	`background_noise_type` text DEFAULT '' NOT NULL,
	`background_noise_severity` text NOT NULL,
	`audio_quality` text NOT NULL,
	`speaker_overlap_present` integer NOT NULL,
	`long_silence_present` integer NOT NULL,
	`confidence` real NOT NULL,
	`result_json` text NOT NULL,
	`engine1_json` text,
	`engine2_json` text,
	`tiebreak_json` text,
	`text_json` text,
	`container_json` text,
	`sidecar_json` text,
	`notes_json` text,
	`tiebreak_used` integer DEFAULT 0 NOT NULL,
	`agreement` real,
	`language` text,
	`t_whisper_ms` integer,
	`t_gemini_audio_ms` integer,
	`t_text_vote_ms` integer,
	`t_tiebreak_ms` integer,
	`t_total_ms` integer,
	`cost_usd` real,
	`created_at` text DEFAULT (datetime('now')) NOT NULL,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `idx_results_batch` ON `results` (`batch_id`);--> statement-breakpoint
CREATE TABLE `usage` (
	`day` text PRIMARY KEY NOT NULL,
	`audio_sec` real DEFAULT 0 NOT NULL,
	`cost_usd` real DEFAULT 0 NOT NULL
);
