ALTER TABLE recordings ADD COLUMN drive_account TEXT NOT NULL DEFAULT 'drive1';
CREATE INDEX IF NOT EXISTS recordings_drive_account_idx
  ON recordings(drive_account, drive_id);
