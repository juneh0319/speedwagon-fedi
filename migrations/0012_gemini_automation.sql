CREATE TABLE automation_jobs (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('draft','send_review','review','final','done','failed','cancelled')),
  paused INTEGER NOT NULL DEFAULT 0,
  draft TEXT,
  feedback TEXT,
  result TEXT,
  error TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  review_ms INTEGER,
  lease_until INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX automation_one_active ON automation_jobs ((1))
  WHERE state IN ('draft','send_review','review','final');
CREATE TABLE automation_calls (
  slot INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  reserved_ms INTEGER NOT NULL
);
CREATE INDEX automation_calls_time ON automation_calls (reserved_ms);
CREATE INDEX automation_calls_job ON automation_calls (job_id, phase);
