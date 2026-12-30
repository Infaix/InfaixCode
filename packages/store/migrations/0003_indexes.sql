-- Deleting a chat and old checkpoints looks up each stored file, and every stop looks for open questions.
CREATE INDEX IF NOT EXISTS checkpoint_files_blob ON checkpoint_files(blob_sha);
CREATE INDEX IF NOT EXISTS approvals_session ON approvals(session_id);
CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status, requested_at);
