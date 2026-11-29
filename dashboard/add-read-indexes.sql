CREATE INDEX IF NOT EXISTS recordings_username_created_idx
  ON recordings(username, created_at DESC);
CREATE INDEX IF NOT EXISTS recordings_missing_duration_idx
  ON recordings(drive_id) WHERE duration_seconds IS NULL OR duration_seconds <= 0;
