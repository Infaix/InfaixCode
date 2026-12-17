CREATE TABLE checkpoints (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  label TEXT,
  bash_after INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX checkpoints_session ON checkpoints(session_id);

CREATE TABLE checkpoint_files (
  checkpoint_id TEXT NOT NULL,
  path TEXT NOT NULL,
  blob_sha TEXT,
  existed INTEGER NOT NULL,
  PRIMARY KEY(checkpoint_id, path)
);

CREATE TABLE todos (
  session_id TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
