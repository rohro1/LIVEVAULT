import sys
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))
import full_live

PARTS = [
    {"drive_id": "id_part_two_0000", "drive_account": "drive2", "part_number": 2,
     "room_id": "room", "file_size": 20, "duration_seconds": 900},
    {"drive_id": "id_part_one_0000", "drive_account": "drive1", "part_number": 1,
     "room_id": "room", "file_size": 20, "duration_seconds": 900},
]
OLD_FULL = {"drive_id": "old_full_id_0000", "drive_account": "drive1"}


class FullLiveTests(unittest.TestCase):
    def run_main(self, session):
        self.calls, self.downloads = [], []

        def dashboard(path, method="GET", body=None):
            self.calls.append((path, method, body))
            return session if path.startswith("/api/internal/full-live/session") else {"ok": True}

        def download(file_id, token, destination):
            self.downloads.append((file_id, token))
            Path(destination).write_bytes(b"x")

        def ffmpeg(command, **_kwargs):
            self.listing = Path(command[command.index("-i") + 1]).read_text()
            Path(command[-1]).write_bytes(b"full")
            return Mock(returncode=0)

        verified = {"id": "new_full_id_0000", "size": "4",
                    "webViewLink": "https://drive.google.com/file/d/x/view"}
        with patch.object(sys, "argv", ["full_live.py", "alice", "20261129_100000"]), \
             patch("full_live.dashboard_request", side_effect=dashboard), \
             patch("full_live.drive_accounts", return_value=[{"name": "drive1"}, {"name": "drive2"}]), \
             patch("full_live.refresh_token", side_effect=lambda a: "tok-" + a["name"]), \
             patch("full_live.download_part", side_effect=download), \
             patch("full_live.subprocess.run", side_effect=ffmpeg), \
             patch("full_live.probe_duration", return_value=1800.0), \
             patch("full_live.drive_upload", return_value=verified) as upload, \
             patch("full_live.notify_dashboard") as notify, \
             patch("full_live.delete_recording") as delete:
            try:
                full_live.main()
            finally:
                self.upload, self.notify, self.delete = upload, notify, delete

    def test_joins_parts_in_order_uploads_full_and_replaces_old(self):
        self.run_main({"parts": PARTS, "full": [OLD_FULL]})
        self.assertEqual(self.downloads, [("id_part_one_0000", "tok-drive1"), ("id_part_two_0000", "tok-drive2")])
        self.assertEqual(self.listing, "file 'p0001.mp4'\nfile 'p0002.mp4'\n")
        self.assertEqual(self.upload.call_args.args[1], "alice_room_20261129_100000 - Full.mp4")
        self.notify.assert_called_once()
        self.delete.assert_called_once_with("old_full_id_0000", "tok-drive1")
        self.assertEqual(self.calls[-1][:2], ("/api/internal/full-live/release", "POST"))

    def test_too_large_session_fails_and_still_releases_lock(self):
        big = [{**PARTS[1], "file_size": 7 * 1024 ** 3}]
        with self.assertRaisesRegex(RuntimeError, "too large"):
            self.run_main({"parts": big, "full": []})
        self.assertEqual(self.calls[-1][:2], ("/api/internal/full-live/release", "POST"))


if __name__ == "__main__":
    unittest.main()
