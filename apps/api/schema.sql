CREATE TABLE IF NOT EXISTS batches (
  id            TEXT PRIMARY KEY,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  status        TEXT NOT NULL DEFAULT 'created',
  manifest_name TEXT,
  total_files   INTEGER NOT NULL DEFAULT 0,
  done_files    INTEGER NOT NULL DEFAULT 0,
  error_files   INTEGER NOT NULL DEFAULT 0,
  workflow_id   TEXT,
  started_at    TEXT,
  finished_at   TEXT,
  total_cost_usd  REAL,
  total_audio_sec REAL
);

CREATE TABLE IF NOT EXISTS files (
  id            TEXT PRIMARY KEY,
  batch_id      TEXT NOT NULL REFERENCES batches(id),
  name          TEXT NOT NULL,
  r2_key        TEXT NOT NULL,
  size_bytes    INTEGER,
  duration_sec  REAL,
  status        TEXT NOT NULL DEFAULT 'pending',
  error_stage   TEXT,
  error_message TEXT,
  expected_json TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  position      INTEGER NOT NULL DEFAULT 0,
  UNIQUE (batch_id, name)
);
CREATE INDEX IF NOT EXISTS idx_files_batch ON files(batch_id, status);

CREATE TABLE IF NOT EXISTS results (
  file_id       TEXT PRIMARY KEY REFERENCES files(id),
  batch_id      TEXT NOT NULL,
  emotional_tone            TEXT NOT NULL,
  emotional_intensity       TEXT NOT NULL,
  background_noise_present  INTEGER NOT NULL,
  background_noise_type     TEXT NOT NULL DEFAULT '',
  background_noise_severity TEXT NOT NULL,
  audio_quality             TEXT NOT NULL,
  speaker_overlap_present   INTEGER NOT NULL,
  long_silence_present      INTEGER NOT NULL,
  confidence                REAL NOT NULL,
  result_json   TEXT NOT NULL,
  engine1_json  TEXT,
  engine2_json  TEXT,
  tiebreak_json TEXT,
  text_json     TEXT,
  container_json TEXT,   -- decode-free Opus stats (existing DBs: ALTER TABLE results ADD COLUMN container_json TEXT)
  sidecar_json  TEXT,    -- acoustic sidecar: DNSMOS/YAMNet/overlap (existing DBs: ALTER TABLE results ADD COLUMN sidecar_json TEXT)
  notes_json    TEXT,
  tiebreak_used INTEGER NOT NULL DEFAULT 0,
  agreement     REAL,
  language      TEXT,
  t_whisper_ms  INTEGER,
  t_gemini_audio_ms INTEGER,
  t_text_vote_ms    INTEGER,
  t_tiebreak_ms INTEGER,
  t_total_ms    INTEGER,
  cost_usd      REAL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS usage (
  day        TEXT PRIMARY KEY,
  audio_sec  REAL NOT NULL DEFAULT 0,
  cost_usd   REAL NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_results_batch ON results(batch_id);
