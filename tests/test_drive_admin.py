import io
import json
import os
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))

from drive_admin import (
    DriveFileUnavailable,
    backfill_durations,
    consolidate_drive_folders,
    dashboard_request,
    delete_recording,
    drive_file,
    livevault_drive_recordings,
    move_drive_item,
    organize_recordings,
    probe_drive_duration,
    transfer_all_drive_recordings_to_github,
    transfer_drive_recording_to_github,
    transfer_drive_recordings_batch,
    verify_drive_file_across_accounts,
)
from github_storage import GitHubStorageError
from record import APIError


class DriveAdminTests(unittest.TestCase):
    def test_drive_verification_checks_all_configured_accounts_without_dashboard(self):
        output = io.StringIO()
        accounts = [{"name": "drive1"}, {"name": "drive2"}]
        with patch("drive_admin.drive_accounts", return_value=accounts), patch(
            "drive_admin.refresh_token", side_effect=["token-one", "token-two"]
        ), patch(
            "drive_admin.drive_file",
            side_effect=[
                APIError(404),
                {
                    "id": "1--TgKGEUrNO3l9_l1ljcuvWip5KyPsI1",
                    "name": "recording.mp4",
                    "size": "123",
                },
            ],
        ) as drive_file_lookup, patch(
            "drive_admin.dashboard_request"
        ) as dashboard, redirect_stdout(output):
            verify_drive_file_across_accounts("1--TgKGEUrNO3l9_l1ljcuvWip5KyPsI1")

        self.assertEqual(
            drive_file_lookup.call_args_list,
            [
                call("1--TgKGEUrNO3l9_l1ljcuvWip5KyPsI1", "token-one"),
                call("1--TgKGEUrNO3l9_l1ljcuvWip5KyPsI1", "token-two"),
            ],
        )
        dashboard.assert_not_called()
        self.assertIn("file visible in Drive account=drive2", output.getvalue())

    def test_drive_verification_reports_unavailable_without_claiming_deleted(self):
        output = io.StringIO()
        accounts = [{"name": "drive1"}, {"name": "drive2"}]
        with patch("drive_admin.drive_accounts", return_value=accounts), patch(
            "drive_admin.refresh_token", side_effect=["token-one", "token-two"]
        ), patch("drive_admin.drive_file", side_effect=APIError(404)), redirect_stdout(output):
            verify_drive_file_across_accounts("1--TgKGEUrNO3l9_l1ljcuvWip5KyPsI1")

        self.assertIn("not visible in any configured Drive account", output.getvalue())
        self.assertIn("cannot distinguish deletion from missing access", output.getvalue())

    def test_bulk_github_migration_pages_all_recordings(self):
        first_page = [
            {
                "drive_id": f"drive_file_{10001 + index:05}",
                "username": "alice",
                "room_id": "room",
                "started_at": "20261108_120000",
                "part_number": index + 1,
                "filename": f"alice_room_20261108_120000_part{index + 1:03}.mp4",
                "drive_account": "drive1",
            }
            for index in range(200)
        ]

        def dashboard(path, method="GET", body=None):
            self.assertEqual(path, "/api/internal/held")
            return {"held": []}

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch("drive_admin.dashboard_request", side_effect=dashboard), patch(
            "drive_admin.livevault_drive_recordings", return_value=first_page
        ), patch(
            "drive_admin.transfer_drive_recording_to_github"
        ) as transfer:
            transfer_all_drive_recordings_to_github("copy")

        self.assertEqual(transfer.call_count, 200)
        self.assertEqual(transfer.call_args_list[0].args[0], "drive_file_10001")
        self.assertEqual(transfer.call_args_list[-1].args[0], "drive_file_10200")
        self.assertTrue(all(call.args[1] == "copy" for call in transfer.call_args_list))

    def test_github_migration_batch_caps_items_and_reports_resume_cursor(self):
        recordings = [
            {
                "drive_id": f"drive_file_1000{index}",
                "filename": f"alice_room_20261108_120000_part{index:03}.mp4",
                "username": "alice",
                "room_id": "room",
                "started_at": "20261108_120000",
                "part_number": index,
            }
            for index in range(1, 4)
        ]
        output = io.StringIO()

        def dashboard(path, method="GET", body=None):
            self.assertEqual(path, "/api/internal/held")
            return {"held": []}

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch("drive_admin.dashboard_request", side_effect=dashboard), patch(
            "drive_admin.livevault_drive_recordings", return_value=recordings
        ), patch(
            "drive_admin.transfer_drive_recording_to_github"
        ) as transfer, redirect_stdout(output):
            transfer_drive_recordings_batch("drive1", "", 2, "copy")

        self.assertEqual(transfer.call_count, 2)
        self.assertIn("NEXT_DRIVE_ID=drive_file_10002", output.getvalue())

    def test_batch_resume_cursor_filters_drive_inventory(self):
        recordings = [
            {"drive_id": f"drive_file_1000{index}", "filename": f"part{index}.mp4"}
            for index in range(1, 4)
        ]
        output = io.StringIO()

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch(
            "drive_admin.dashboard_request", return_value={"held": []}
        ), patch(
            "drive_admin.livevault_drive_recordings", return_value=recordings
        ), patch(
            "drive_admin.transfer_drive_recording_to_github"
        ) as transfer, redirect_stdout(output):
            transfer_drive_recordings_batch(
                "drive1", "drive_file_10001", 10, "copy"
            )

        self.assertEqual(
            [call.args[0] for call in transfer.call_args_list],
            ["drive_file_10002", "drive_file_10003"],
        )
        self.assertIn("NEXT_DRIVE_ID=drive_file_10003", output.getvalue())

    def test_drive_inventory_walks_livevault_folders_and_ignores_dashboard(self):
        root = {"id": "root_folder_12345", "mimeType": "application/vnd.google-apps.folder"}
        user = {"id": "user_folder_12345", "mimeType": "application/vnd.google-apps.folder"}
        date = {"id": "date_folder_12345", "mimeType": "application/vnd.google-apps.folder"}
        video = {
            "id": "drive_file_12345",
            "name": "alice_room_20261108_120000_part001.mp4",
            "mimeType": "video/mp4",
        }

        with patch("drive_admin.drive_folders", return_value=[root]), patch(
            "drive_admin.drive_children",
            side_effect=[
                [user],
                [date],
                [video, {"id": "other_file_12345", "name": "unrelated.mp4"}],
            ],
        ) as children:
            recordings = livevault_drive_recordings("access-token", "drive2")

        self.assertEqual(
            recordings,
            [{
                "drive_id": "drive_file_12345",
                "username": "alice",
                "room_id": "room",
                "started_at": "20261108_120000",
                "part_number": 1,
                "filename": "alice_room_20261108_120000_part001.mp4",
                "drive_account": "drive2",
            }],
        )
        self.assertEqual(children.call_count, 3)

    def test_single_transfer_uses_drive_inventory_and_metadata(self):
        recording = {
            "drive_id": "drive_file_12345",
            "username": "alice",
            "room_id": "room",
            "started_at": "20261108_120000",
            "part_number": 1,
            "filename": "alice_room_20261108_120000_part001.mp4",
            "drive_account": "drive1",
        }

        def dashboard(path, method="GET", body=None):
            self.assertEqual(path, "/api/internal/held")
            return {"held": []}

        def download(_file_id, _token, path):
            Path(path).write_bytes(b"video")

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch(
            "drive_admin.livevault_drive_recordings", return_value=[recording]
        ), patch(
            "drive_admin.drive_file",
            return_value={
                "id": recording["drive_id"],
                "name": recording["filename"],
                "size": "5",
                "trashed": False,
                "videoMediaMetadata": {"durationMillis": "30000"},
            },
        ), patch(
            "drive_admin.download_drive_recording", side_effect=download
        ), patch(
            "drive_admin.dashboard_request", side_effect=dashboard
        ), patch("drive_admin.held_upload") as upload:
            transfer_drive_recording_to_github(recording["drive_id"], "copy")

        self.assertEqual(upload.call_args.args[1:], (
            recording["filename"],
            "alice",
            "room",
            "20261108_120000",
            1,
            30,
        ))

    def test_github_migration_batch_skips_oversized_file_without_blocking_later_files(self):
        recordings = [
            {"drive_id": "drive_file_10001", "filename": "oversized.mp4"},
            {"drive_id": "drive_file_10002", "filename": "part002.mp4"},
        ]
        output = io.StringIO()

        def dashboard(path, method="GET", body=None):
            self.assertEqual(path, "/api/internal/held")
            return {"held": []}

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch("drive_admin.dashboard_request", side_effect=dashboard), patch(
            "drive_admin.livevault_drive_recordings", return_value=recordings
        ), patch(
            "drive_admin.transfer_drive_recording_to_github",
            side_effect=[
                GitHubStorageError(
                    "This recording exceeds GitHub's 2 GiB per-file limit"
                ),
                None,
            ],
        ) as transfer, redirect_stdout(output):
            transfer_drive_recordings_batch("drive1", "", 10, "copy")

        self.assertEqual(transfer.call_count, 2)
        self.assertIn("skipped_oversized=1", output.getvalue())
        self.assertIn("NEXT_DRIVE_ID=drive_file_10002", output.getvalue())

    def test_github_migration_batch_skips_drive_files_missing_from_all_accounts(self):
        recordings = [
            {"drive_id": "drive_file_10001", "filename": "deleted.mp4"},
            {"drive_id": "drive_file_10002", "filename": "present.mp4"},
        ]
        output = io.StringIO()

        def dashboard(path, method="GET", body=None):
            return {"held": []} if path == "/api/internal/held" else {"recordings": recordings}

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch("drive_admin.dashboard_request", side_effect=dashboard), patch(
            "drive_admin.transfer_drive_recording_to_github",
            side_effect=[DriveFileUnavailable(), None],
        ) as transfer, patch(
            "drive_admin.verify_drive_file_across_accounts", return_value=False
        ) as verify, redirect_stdout(output):
            transfer_drive_recordings_batch("drive1", "", 10, "copy")

        self.assertEqual(transfer.call_count, 2)
        verify.assert_called_once_with("drive_file_10001")
        self.assertIn("skipped_missing=1", output.getvalue())
        self.assertIn("NEXT_DRIVE_ID=drive_file_10002", output.getvalue())

    def test_github_migration_batch_stops_if_missing_file_is_visible_on_another_drive(self):
        recording = {"drive_id": "drive_file_10001", "filename": "misassigned.mp4"}
        output = io.StringIO()

        def dashboard(path, method="GET", body=None):
            return {"held": []} if path == "/api/internal/held" else {"recordings": [recording]}

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch("drive_admin.dashboard_request", side_effect=dashboard), patch(
            "drive_admin.transfer_drive_recording_to_github",
            side_effect=DriveFileUnavailable(),
        ), patch(
            "drive_admin.verify_drive_file_across_accounts", return_value=True
        ), redirect_stdout(output), self.assertRaisesRegex(RuntimeError, "batch stopped"):
            transfer_drive_recordings_batch("drive1", "", 10, "copy")

        self.assertIn("visible in another configured Drive account", output.getvalue())
        self.assertIn("NEXT_DRIVE_ID=(start)", output.getvalue())

    def test_github_migration_batch_resume_cursor_does_not_skip_failed_file(self):
        recordings = [
            {"drive_id": "drive_file_10001", "filename": "part001.mp4"},
            {"drive_id": "drive_file_10002", "filename": "part002.mp4"},
        ]
        output = io.StringIO()

        def dashboard(path, method="GET", body=None):
            self.assertEqual(path, "/api/internal/held")
            return {"held": []}

        with patch("drive_admin.drive_accounts", return_value=[{"name": "drive1"}]), patch(
            "drive_admin.refresh_token", return_value="access-token"
        ), patch("drive_admin.dashboard_request", side_effect=dashboard), patch(
            "drive_admin.livevault_drive_recordings", return_value=recordings
        ), patch(
            "drive_admin.transfer_drive_recording_to_github",
            side_effect=[None, APIError(403)],
        ), redirect_stdout(output), self.assertRaisesRegex(RuntimeError, "batch stopped"):
            transfer_drive_recordings_batch("drive1", "", 10, "copy")

        self.assertIn("failed Drive ID=drive_file_10002", output.getvalue())
        self.assertIn("HTTP 403", output.getvalue())
        self.assertIn("NEXT_DRIVE_ID=drive_file_10001", output.getvalue())

    def test_move_deletes_drive_only_after_github_copy_is_registered(self):
        recording = {
            "drive_id": "drive_file_12345",
            "username": "alice",
            "room_id": "room",
            "started_at": "20261108_120000",
            "part_number": 1,
            "filename": "part001.mp4",
            "duration_seconds": 30,
            "drive_account": "drive1",
        }

        def download(_file_id, _token, path):
            Path(path).write_bytes(b"video")

        with patch("drive_admin.drive_file", return_value={
            "id": recording["drive_id"],
            "name": recording["filename"],
            "size": "5",
            "trashed": False,
            "videoMediaMetadata": {"durationMillis": "30000"},
        }), patch("drive_admin.download_drive_recording", side_effect=download), patch(
            "drive_admin.dashboard_request", return_value={"held": []}
        ), patch("drive_admin.held_upload") as upload, patch(
            "drive_admin.delete_recording"
        ) as delete:
            transfer_drive_recording_to_github(
                recording["drive_id"],
                "move",
                recording=recording,
                token="access-token",
            )

        upload.assert_called_once()
        delete.assert_called_once_with(recording["drive_id"], "access-token", recording)

    def test_failed_github_upload_keeps_drive_source(self):
        recording = {
            "drive_id": "drive_file_12345",
            "username": "alice",
            "room_id": "room",
            "started_at": "20261108_120000",
            "part_number": 1,
            "filename": "part001.mp4",
            "duration_seconds": 30,
            "drive_account": "drive1",
        }

        def download(_file_id, _token, path):
            Path(path).write_bytes(b"video")

        with patch("drive_admin.drive_file", return_value={
            "id": recording["drive_id"],
            "name": recording["filename"],
            "size": "5",
            "trashed": False,
            "videoMediaMetadata": {"durationMillis": "30000"},
        }), patch("drive_admin.download_drive_recording", side_effect=download), patch(
            "drive_admin.dashboard_request", return_value={"held": []}
        ), patch("drive_admin.held_upload", side_effect=RuntimeError("GitHub unavailable")), patch(
            "drive_admin.delete_recording"
        ) as delete, self.assertRaisesRegex(RuntimeError, "GitHub unavailable"):
            transfer_drive_recording_to_github(
                recording["drive_id"],
                "move",
                recording=recording,
                token="access-token",
            )

        delete.assert_not_called()

    def test_dashboard_request_uses_ingest_bearer_token(self):
        with patch.dict(
            os.environ,
            {
                "DASHBOARD_API_URL": "https://livevault.example",
                "DASHBOARD_API_TOKEN": "dashboard-token",
            },
        ), patch(
            "drive_admin.api_request",
            return_value=(200, {}, b"{\"recordings\":[]}"),
        ) as request:
            dashboard_request("/api/internal/recordings/missing-duration")

        self.assertEqual(
            request.call_args.kwargs["headers"]["Authorization"],
            "Bearer dashboard-token",
        )

    def test_drive_file_uses_google_access_token(self):
        with patch(
            "drive_admin.api_request",
            return_value=(200, {}, b"{\"id\":\"drive_file_12345\"}"),
        ) as request:
            drive_file("drive_file_12345", "access-token")

        self.assertEqual(
            request.call_args.kwargs["headers"]["Authorization"],
            "Bearer access-token",
        )

    def test_move_drive_item_verifies_parent_change(self):
        item = {
            "id": "drive_file_12345",
            "name": "part001.mp4",
            "parents": ["duplicate-folder"],
        }
        with patch(
            "drive_admin.api_request",
            return_value=(
                200,
                {},
                json.dumps({
                    "id": item["id"],
                    "name": item["name"],
                    "parents": ["canonical-folder"],
                    "trashed": False,
                }).encode(),
            ),
        ) as move_request:
            move_drive_item(item, "duplicate-folder", "canonical-folder", "access-token")

        self.assertIn("addParents=canonical-folder", move_request.call_args.args[0])
        self.assertIn("removeParents=duplicate-folder", move_request.call_args.args[0])

    def test_video_duration_probe_downloads_from_drive_and_uses_ffprobe(self):
        response = io.BytesIO(b"video data")

        def run_ffprobe(command, **kwargs):
            with open(command[-1], "rb") as video:
                self.assertEqual(video.read(), b"video data")
            return SimpleNamespace(returncode=0, stdout="302.456\n")

        with patch("drive_admin.urllib.request.urlopen", return_value=response) as download, patch(
            "drive_admin.subprocess.run", side_effect=run_ffprobe
        ):
            duration = probe_drive_duration("drive_file_12345", "access-token")

        self.assertEqual(duration, 302.456)
        self.assertIn("alt=media", download.call_args.args[0].full_url)
        self.assertEqual(
            download.call_args.args[0].headers["Authorization"],
            "Bearer access-token",
        )

    def test_backfill_saves_exact_duration_from_drive_video_metadata(self):
        requests = []
        recording = {
            "drive_id": "drive_file_12345",
            "filename": "alice_room_20261108_120000_part001.mp4",
        }

        def dashboard_request(path, method="GET", body=None):
            requests.append((path, method, body))
            if "/missing-duration?" in path:
                return {"recordings": [recording]}
            return {"ok": True}

        with patch("drive_admin.dashboard_request", side_effect=dashboard_request), patch(
            "drive_admin.drive_file",
            return_value={
                "id": recording["drive_id"],
                "name": recording["filename"],
                "trashed": False,
                "videoMediaMetadata": {"durationMillis": "302450"},
            },
        ):
            backfill_durations("access-token")

        self.assertEqual(
            requests[-1],
            (
                "/api/internal/recordings/drive_file_12345",
                "PATCH",
                {"duration_seconds": 302.45},
            ),
        )

    def test_backfill_probes_video_when_drive_metadata_has_no_duration(self):
        requests = []
        recording = {
            "drive_id": "drive_file_12345",
            "filename": "alice_room_20261108_120000_part001.mp4",
        }

        def dashboard_request(path, method="GET", body=None):
            requests.append((path, method, body))
            if "/missing-duration?" in path:
                return {"recordings": [recording]}
            return {"ok": True}

        with patch("drive_admin.dashboard_request", side_effect=dashboard_request), patch(
            "drive_admin.drive_file",
            return_value={
                "id": recording["drive_id"],
                "name": recording["filename"],
                "trashed": False,
            },
        ), patch("drive_admin.probe_drive_duration", return_value=302.456) as probe:
            backfill_durations("access-token")

        probe.assert_called_once_with(recording["drive_id"], "access-token")
        self.assertEqual(
            requests[-1],
            (
                "/api/internal/recordings/drive_file_12345",
                "PATCH",
                {"duration_seconds": 302.456},
            ),
        )

    def test_organize_moves_only_verified_dashboard_recordings_to_date_folder(self):
        recording = {
            "drive_id": "drive_file_12345",
            "username": "alice",
            "started_at": "20261108_120000",
            "filename": "alice_room_20261108_120000_part001.mp4",
        }
        with patch(
            "drive_admin.dashboard_request",
            side_effect=lambda path, **_: (
                {"usernames": ["alice"]}
                if path == "/api/internal/accounts"
                else {"recordings": [recording]}
            ),
        ), patch(
            "drive_admin.drive_file",
            return_value={
                "id": recording["drive_id"],
                "name": recording["filename"],
                "trashed": False,
                "parents": ["old-folder"],
            },
        ), patch(
            "drive_admin.recording_folder_id",
            return_value="date-folder",
        ), patch(
            "drive_admin.drive_folders",
            return_value=[{
                "id": "date-folder",
                "name": "2026-11-08",
                "mimeType": "application/vnd.google-apps.folder",
                "parents": ["user-folder"],
            }],
        ), patch(
            "drive_admin.api_request",
            return_value=(
                200,
                {},
                json.dumps({
                    "id": recording["drive_id"],
                    "name": recording["filename"],
                    "parents": ["date-folder"],
                    "trashed": False,
                }).encode(),
            ),
        ) as move_request, patch(
            "drive_admin.consolidate_drive_folders",
            return_value=(0, 0, 0, 0),
        ) as consolidate:
            organize_recordings("access-token")

        move_url = move_request.call_args.args[0]
        self.assertIn("addParents=date-folder", move_url)
        self.assertIn("removeParents=old-folder", move_url)
        self.assertEqual(move_request.call_args.kwargs["method"], "PATCH")
        consolidate.assert_called_once_with("access-token", ["alice"], ["alice"])

    def test_organize_skips_files_already_in_their_destination_folder(self):
        recording = {
            "drive_id": "drive_file_12345",
            "username": "alice",
            "started_at": "20261108_120000",
            "filename": "alice_room_20261108_120000_part001.mp4",
        }
        with patch(
            "drive_admin.dashboard_request",
            side_effect=lambda path, **_: (
                {"usernames": ["alice"]}
                if path == "/api/internal/accounts"
                else {"recordings": [recording]}
            ),
        ), patch(
            "drive_admin.drive_file",
            return_value={
                "id": recording["drive_id"],
                "name": recording["filename"],
                "trashed": False,
                "parents": ["date-folder"],
            },
        ), patch(
            "drive_admin.recording_folder_id",
            return_value="date-folder",
        ), patch(
            "drive_admin.drive_folders",
            return_value=[{
                "id": "date-folder",
                "name": "2026-11-08",
                "mimeType": "application/vnd.google-apps.folder",
                "parents": ["user-folder"],
            }],
        ), patch("drive_admin.api_request") as move_request, patch(
            "drive_admin.consolidate_drive_folders",
            return_value=(0, 0, 0, 0),
        ):
            organize_recordings("access-token")

        move_request.assert_not_called()

    def test_consolidate_merges_duplicate_user_and_root_folders(self):
        root = {
            "id": "root-folder",
            "name": "LIVEVAULT",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
        }
        duplicate_root = {
            "id": "duplicate-root",
            "name": "LIVEVAULT",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
        }
        canonical_user = {
            "id": "user-folder",
            "name": "alice",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root-folder"],
        }
        duplicate_user = {
            "id": "duplicate-user",
            "name": "alice",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["duplicate-root"],
        }
        canonical_date = {
            "id": "date-folder",
            "name": "2026-11-08",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["user-folder"],
        }
        duplicate_date = {
            "id": "duplicate-date",
            "name": "2026-11-08",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["duplicate-user"],
        }
        file = {
            "id": "recording-file",
            "name": "alice_part001.mp4",
            "mimeType": "video/mp4",
            "parents": ["duplicate-date"],
        }

        def children(folder_id, _token):
            return {
                "root-folder": [canonical_user],
                "duplicate-root": [duplicate_user],
                "user-folder": [canonical_date],
                "duplicate-user": [duplicate_date],
                "date-folder": [],
                "duplicate-date": [file],
            }.get(folder_id, [])

        def ensure_folder(name, _token, parent_id=None):
            return {
                ("alice", "root-folder"): "user-folder",
                ("2026-11-08", "user-folder"): "date-folder",
            }[(name, parent_id)]

        with patch(
            "drive_admin.drive_folders",
            return_value=[root, duplicate_root],
        ), patch(
            "drive_admin.drive_children",
            side_effect=children,
        ), patch(
            "drive_admin.ensure_drive_folder",
            side_effect=ensure_folder,
        ), patch("drive_admin.move_drive_item") as move_item, patch(
            "drive_admin.trash_empty_folder",
            return_value=True,
        ) as trash:
            result = consolidate_drive_folders("access-token", ["alice"], [])

        self.assertEqual(result, (3, 0, 0, 0))
        move_item.assert_called_once_with(file, "duplicate-date", "date-folder", "access-token")
        self.assertEqual(trash.call_count, 3)

    def test_consolidate_creates_user_folder_for_dashboard_account(self):
        root = {
            "id": "root-folder",
            "name": "LIVEVAULT",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
        }
        with patch(
            "drive_admin.drive_folders",
            return_value=[root],
        ), patch(
            "drive_admin.drive_children",
            side_effect=[
                [],
                [{
                    "id": "user-folder",
                    "name": "alice",
                    "mimeType": "application/vnd.google-apps.folder",
                    "parents": ["root-folder"],
                }],
                [],
            ],
        ), patch(
            "drive_admin.ensure_drive_folder",
            side_effect=lambda name, _token, parent_id=None: (
                "user-folder" if name == "alice" else "date-folder"
            ),
        ) as ensure_folder, patch(
            "drive_admin.trash_empty_folder",
            return_value=True,
        ):
            result = consolidate_drive_folders("access-token", ["alice"], [])

        self.assertEqual(result, (0, 0, 0, 0))
        ensure_folder.assert_called_once_with("alice", "access-token", "root-folder")

    def test_consolidate_preserves_duplicate_folders_with_contents(self):
        root = {
            "id": "root-folder",
            "name": "LIVEVAULT",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
        }
        duplicate_root = {
            "id": "duplicate-root",
            "name": "LIVEVAULT",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
        }
        canonical_user = {
            "id": "user-folder",
            "name": "alice",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root-folder"],
        }
        duplicate_user = {
            "id": "duplicate-user",
            "name": "alice",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["duplicate-root"],
        }
        with patch(
            "drive_admin.drive_folders",
            return_value=[root, duplicate_root],
        ), patch(
            "drive_admin.drive_children",
            side_effect=lambda folder_id, _token: {
                "root-folder": [canonical_user],
                "duplicate-root": [duplicate_user],
                "user-folder": [],
                "duplicate-user": [{"id": "untracked-item"}],
            }.get(folder_id, []),
        ), patch(
            "drive_admin.ensure_drive_folder",
            side_effect=lambda name, _token, parent_id=None: (
            "user-folder" if name == "alice" else "date-folder"
            ),
        ), patch(
            "drive_admin.trash_empty_folder",
            return_value=False,
        ) as trash:
            result = consolidate_drive_folders("access-token", ["alice"], [])

        self.assertEqual(result, (0, 2, 0, 0))
        self.assertEqual(trash.call_count, 2)

    def test_consolidate_removes_only_empty_folder_for_removed_account(self):
        root = {
            "id": "root-folder",
            "name": "LIVEVAULT",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root"],
        }
        user = {
            "id": "user-folder",
            "name": "alice",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["root-folder"],
        }
        date = {
            "id": "date-folder",
            "name": "2026-11-08",
            "mimeType": "application/vnd.google-apps.folder",
            "parents": ["user-folder"],
        }
        with patch(
            "drive_admin.drive_folders",
            return_value=[root],
        ), patch(
            "drive_admin.drive_children",
            side_effect=lambda folder_id, _token: {
                "root-folder": [user],
                "user-folder": [date],
                "date-folder": [],
            }.get(folder_id, []),
        ), patch(
            "drive_admin.ensure_drive_folder",
                side_effect=lambda name, _token, parent_id=None: (
                    "user-folder" if name == "alice" else "date-folder"
                ),
        ), patch(
            "drive_admin.trash_empty_folder",
            return_value=True,
        ) as trash:
            result = consolidate_drive_folders("access-token", [], [])

        self.assertEqual(result, (0, 0, 2, 0))
        self.assertEqual(trash.call_count, 2)

    def test_delete_requires_drive_metadata_to_match_dashboard_record(self):
        recording = {
            "drive_id": "drive_file_12345",
            "filename": "alice_room_20261108_120000_part001.mp4",
        }
        requests = []

        def dashboard_request(path, method="GET", body=None):
            requests.append((path, method))
            return recording if method == "GET" else {"ok": True}

        with patch("drive_admin.dashboard_request", side_effect=dashboard_request), patch(
            "drive_admin.drive_file",
            return_value={
                "id": recording["drive_id"],
                "name": recording["filename"],
                "trashed": False,
            },
        ), patch("drive_admin.api_request", return_value=(204, {}, b"")) as drive_request:
            delete_recording(recording["drive_id"], "access-token")

        self.assertEqual(drive_request.call_args.kwargs["method"], "DELETE")
        self.assertEqual(requests[-1], (
            "/api/internal/recordings/drive_file_12345",
            "DELETE",
        ))

    def test_delete_rejects_mismatched_drive_file_metadata(self):
        recording = {
            "drive_id": "drive_file_12345",
            "filename": "alice_room_20261108_120000_part001.mp4",
        }
        with patch("drive_admin.dashboard_request", return_value=recording), patch(
            "drive_admin.drive_file",
            return_value={"id": recording["drive_id"], "name": "unrelated.mp4"},
        ), patch("drive_admin.api_request") as drive_request, self.assertRaisesRegex(
            RuntimeError, "did not match the recording metadata"
        ):
            delete_recording(recording["drive_id"], "access-token")

        drive_request.assert_not_called()


if __name__ == "__main__":
    unittest.main()
