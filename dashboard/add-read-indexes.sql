CREATE INDEX IF NOT EXISTS recordings_username_idx ON recordings(username);
CREATE INDEX IF NOT EXISTS recordings_missing_duration_idx
  ON recordings(drive_id) WHERE duration_seconds IS NULL OR duration_seconds <= 0;
