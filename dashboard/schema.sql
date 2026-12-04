CREATE TABLE IF NOT EXISTS accounts (
  username TEXT PRIMARY KEY,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS recordings (
  drive_id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  room_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  filename TEXT NOT NULL,
  drive_url TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  duration_seconds REAL NOT NULL DEFAULT 0,
  drive_account TEXT NOT NULL DEFAULT 'drive1',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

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

CREATE INDEX IF NOT EXISTS recordings_created_at_idx
  ON recordings(created_at DESC);
CREATE INDEX IF NOT EXISTS recordings_drive_account_idx
  ON recordings(drive_account, drive_id);

CREATE TABLE IF NOT EXISTS login_attempts (
  ip_hash TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  failures INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dashboard_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS monitor_manual_dispatches (
  scope TEXT PRIMARY KEY,
  dispatched_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS account_status (
  username TEXT PRIMARY KEY,
  online INTEGER CHECK (online IN (0, 1) OR online IS NULL),
  recorder_status TEXT NOT NULL DEFAULT 'idle',
  recording_started_at TEXT,
  checked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_online_at TEXT
);

CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS activity_logs_created_at_idx
  ON activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS recordings_username_created_idx
  ON recordings(username, created_at DESC);
CREATE INDEX IF NOT EXISTS recordings_missing_duration_idx
  ON recordings(drive_id) WHERE duration_seconds IS NULL OR duration_seconds <= 0;
