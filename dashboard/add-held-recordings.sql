CREATE TABLE IF NOT EXISTS held_recordings (
  id TEXT PRIMARY KEY,
  object_key TEXT NOT NULL,
  username TEXT NOT NULL,
  room_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  filename TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  duration_seconds REAL NOT NULL DEFAULT 0,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS held_recordings_created_at_idx
  ON held_recordings(created_at DESC);
