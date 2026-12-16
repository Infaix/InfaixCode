CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT,
  root_path TEXT NOT NULL,
  default_profile TEXT,
  policy_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  title TEXT,
  profile TEXT,
  status TEXT CHECK(status IN ('active','idle','closed')),
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  ts TEXT NOT NULL,
  session_id TEXT,
  task_id TEXT,
  agent_id TEXT,
  project_id TEXT,
  payload_json TEXT NOT NULL
);
CREATE INDEX events_session ON events(session_id, id);
CREATE INDEX events_task ON events(task_id, id);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  kind TEXT CHECK(kind IN ('tool','plan','spend','skill','memory','learning','policy')),
  session_id TEXT,
  task_id TEXT,
  request_json TEXT,
  status TEXT,
  decision_json TEXT,
  requested_at TEXT,
  decided_at TEXT,
  expires_at TEXT
);

CREATE TABLE usage_mirror (
  request_id TEXT PRIMARY KEY,
  ts TEXT,
  session_id TEXT,
  task_id TEXT,
  agent_id TEXT,
  profile TEXT,
  provider TEXT,
  account_id TEXT,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_tokens INTEGER,
  reasoning_tokens INTEGER,
  est_cost_usd REAL,
  reported_cost_usd REAL,
  classification TEXT,
  latency_ms INTEGER
);

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value_json TEXT
);

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  task_id TEXT,
  session_id TEXT,
  profile TEXT,
  model_route TEXT,
  pid INTEGER,
  state TEXT,
  started_at TEXT,
  ended_at TEXT,
  exit_reason TEXT
);

CREATE TABLE process_registry (
  pid INTEGER PRIMARY KEY,
  kind TEXT,
  owner_id TEXT,
  started_at TEXT
);
