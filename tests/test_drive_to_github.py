import json
import os
import sys
import urllib.parse
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))

import drive_to_github


class DriveToGitHubTests(unittest.TestCase):
    def test_collection_counts_existing_assets_and_returns_them_for_indexing(self):
        drive_recording = {
            "username": "alice",
            "room_id": "room",
            "started_at": "20261201_010203",
            "part_number": 1,
            "filename": "alice_123_20261201_010203_part001.mp4",
            "file_size": 1024,
        }
        existing_asset = {
            "asset_id": 53,
            "filename": drive_recording["filename"],
        }
        rows = [
            {**drive_recording},
            {
                **drive_recording,
                "part_number": 2,
                "filename": "alice_123_20261201_010203_part002.mp4",
            },
            {**drive_recording, "username": "bob"},
        ]
        todo, stats, to_register = drive_to_github.collect(
            rows,
            {"alice"},
            {existing_asset["filename"]: existing_asset},
        )

        self.assertEqual(todo, [rows[1]])
        self.assertEqual(stats, {"alice": {"todo": 1, "have": 1}})
        self.assertEqual(to_register, [existing_asset])

    def test_collection_skips_matching_github_only_recording(self):
        held = {
            "username": "alice",
            "room_id": "room",
            "started_at": "20261201_010203",
            "part_number": 1,
            "filename": "alice_123_20261201_010203_part001.mp4",
            "file_size": 1024,
        }
        todo, stats, to_register = drive_to_github.collect(
            [held],
            {"alice"},
            {},
            [held],
        )

        self.assertEqual(todo, [])
        self.assertEqual(stats, {"alice": {"todo": 0, "have": 1}})
        self.assertEqual(to_register, [])

    def test_collection_does_not_skip_held_recording_with_different_size(self):
        held = {
            "username": "alice",
            "room_id": "room",
            "started_at": "20261201_010203",
            "part_number": 1,
            "filename": "alice_123_20261201_010203_part001.mp4",
            "file_size": 1024,
        }
        drive_recording = {**held, "file_size": 2048}
        todo, stats, to_register = drive_to_github.collect(
            [drive_recording],
            {"alice"},
            {},
            [held],
        )

        self.assertEqual(todo, [drive_recording])
        self.assertEqual(stats, {"alice": {"todo": 1, "have": 0}})
        self.assertEqual(to_register, [])

    def test_drive_inventory_reads_live_nested_folder_contents(self):
        account = SimpleNamespace(name="drive1", token=lambda: "access-token")

        def fake_http(url, headers=None, **_kwargs):
            self.assertEqual(headers, {"Authorization": "Bearer access-token"})
            query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
            parent = query["q"][0]
            if "'root' in parents" in parent:
                files = [{"id": "root-folder-123", "mimeType": drive_to_github.DRIVE_FOLDER_MIME}]
            elif "'root-folder-123' in parents" in parent:
                files = [
                    {"id": "nested-folder-123", "mimeType": drive_to_github.DRIVE_FOLDER_MIME},
                    {
                        "id": "drive-video-123",
                        "name": "alice_123_20261201_010203_part001.mp4",
                        "size": "2048",
                    },
                    {"id": "deleted-video-123", "name": "not-a-recording.txt"},
                ]
            elif "'nested-folder-123' in parents" in parent:
                files = [{
                    "id": "drive-video-456",
                    "name": "bob_456_20261202_010203_part002.mp4",
                    "size": "4096",
                }]
            else:
                self.fail(f"Unexpected Drive query: {parent}")
            return 200, json.dumps({"files": files}).encode()

        with patch("drive_to_github.http", side_effect=fake_http):
            recordings = drive_to_github.list_live_drive_recordings([account])

        self.assertEqual(
            [(item["username"], item["drive_id"], item["file_size"]) for item in recordings],
            [("alice", "drive-video-123", 2048), ("bob", "drive-video-456", 4096)],
        )

    def test_existing_assets_include_dashboard_registration_metadata(self):
        release = {
            "id": 41,
            "tag_name": "recordings-alice-2026-12-d1",
            "html_url": "https://github.com/example/videos/releases/tag/recordings-alice-2026-12-d1",
            "assets": [
                {
                    "id": 53,
                    "name": "alice_123_20261201_010203_part001.mp4",
                    "size": 1024,
                    "state": "uploaded",
                    "browser_download_url": "https://github.com/example/videos/releases/download/file.mp4",
                    "created_at": "2026-12-01T06:02:03Z",
                },
                {"id": 54, "name": "unfinished.mp4", "size": 1, "state": "new"},
            ],
        }
        with patch(
            "drive_to_github.http",
            return_value=(200, json.dumps([release]).encode()),
        ):
            existing, releases = drive_to_github.list_existing("example/videos", "token")

        self.assertEqual(releases, {release["tag_name"]: release["id"]})
        self.assertEqual(
            existing["alice_123_20261201_010203_part001.mp4"],
            {
                "asset_id": 53,
                "release_tag": release["tag_name"],
                "release_url": release["html_url"],
                "filename": "alice_123_20261201_010203_part001.mp4",
                "download_url": "https://github.com/example/videos/releases/download/file.mp4",
                "file_size": 1024,
                "created_at": "2026-12-01T06:02:03Z",
            },
        )
        self.assertNotIn("unfinished.mp4", existing)

    def test_existing_assets_are_registered_in_small_batches(self):
        with patch.dict(os.environ, {
            "DASHBOARD_API_URL": "https://dashboard.example",
            "DASHBOARD_API_TOKEN": "secret",
        }):
            reporter = drive_to_github.Reporter("job-12345678")
        assets = [{"asset_id": index} for index in range(101)]
        with patch.object(reporter, "post", return_value={"ok": True}) as post:
            reporter.register_existing(assets)

        self.assertEqual([len(call.args[1]["assets"]) for call in post.call_args_list], [50, 50, 1])

    def test_existing_asset_registration_failure_stops_transfer(self):
        with patch.dict(os.environ, {
            "DASHBOARD_API_URL": "https://dashboard.example",
            "DASHBOARD_API_TOKEN": "secret",
        }):
            reporter = drive_to_github.Reporter("job-12345678")
        with patch.object(reporter, "post", return_value={}):
            with self.assertRaisesRegex(RuntimeError, "Could not register existing GitHub videos"):
                reporter.register_existing([{"asset_id": 1}])


if __name__ == "__main__":
    unittest.main()
