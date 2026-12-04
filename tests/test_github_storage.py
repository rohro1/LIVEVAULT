import io
import json
import sys
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "engine"))

from github_storage import (
    GitHubStorageError,
    _release,
    download_release_asset,
    upload_release_asset,
)


class GitHubStorageTests(unittest.TestCase):
    def test_public_repository_uses_unpublished_draft_release(self):
        with patch(
            "github_storage._api_request",
            side_effect=[
                (200, {"private": False}),
                (404, {}),
                (201, {
                    "id": 123,
                    "tag_name": "livevault-held",
                    "draft": True,
                }),
            ],
        ) as request:
            release = _release("token", "owner/repo", create=True)

        self.assertEqual(release["id"], 123)
        self.assertEqual(request.call_count, 3)
        self.assertEqual(
            request.call_args.kwargs["body"]["draft"],
            True,
        )

    def test_published_release_is_rejected(self):
        with patch(
            "github_storage._api_request",
            side_effect=[
                (200, {"private": True}),
                (200, {
                    "id": 123,
                    "tag_name": "livevault-held",
                    "draft": False,
                }),
            ],
        ), self.assertRaisesRegex(
            GitHubStorageError, "not an unpublished draft"
        ):
            _release("token", "owner/repo", create=True)

    def test_release_asset_uploads_in_bounded_chunks(self):
        payload = b"v" * (2 * 1024 * 1024 + 17)
        name = "held_video.mp4"
        response = Mock(status=201)
        response.read.return_value = json.dumps({
            "id": 123,
            "name": name,
            "size": len(payload),
        }).encode()
        connection = Mock()
        connection.getresponse.return_value = response
        chunks = []
        connection.send.side_effect = chunks.append

        with tempfile.TemporaryDirectory() as temp_dir, patch(
            "github_storage.github_credentials",
            return_value=("token", "owner/repo"),
        ), patch(
            "github_storage._release",
            return_value={
                "id": 456,
                "upload_url": "https://uploads.github.com/repos/owner/repo/releases/456/assets{?name,label}",
            },
        ), patch("github_storage._release_assets", return_value=[]), patch(
            "github_storage.http.client.HTTPSConnection",
            return_value=connection,
        ) as https_connection:
            path = Path(temp_dir) / name
            path.write_bytes(payload)
            asset = upload_release_asset(path, name)

        self.assertEqual(asset["id"], 123)
        self.assertEqual(b"".join(chunks), payload)
        self.assertTrue(all(len(chunk) <= 1024 * 1024 for chunk in chunks))
        https_connection.assert_called_once_with(
            "uploads.github.com", 443, timeout=1800
        )
        connection.putheader.assert_any_call("Content-Length", str(len(payload)))

    def test_signed_download_does_not_receive_github_authorization(self):
        redirect = urllib.error.HTTPError(
            "https://api.github.com/repos/owner/repo/releases/assets/123",
            302,
            "Found",
            {"Location": "https://release-assets.githubusercontent.com/video?signature=test"},
            None,
        )
        opener = Mock()
        opener.open.side_effect = redirect
        response = io.BytesIO(b"video bytes")
        response.__enter__ = lambda: response
        response.__exit__ = lambda *_args: False

        with tempfile.TemporaryDirectory() as temp_dir, patch.dict(
            "os.environ",
            {"GITHUB_TOKEN": "secret-token", "GITHUB_REPOSITORY": "owner/repo"},
        ), patch("github_storage.urllib.request.build_opener", return_value=opener), patch(
            "github_storage.urllib.request.urlopen", return_value=response
        ) as download:
            destination = Path(temp_dir) / "video.mp4"
            download_release_asset(123, destination)
            signed_request = download.call_args.args[0]
            self.assertNotIn("Authorization", signed_request.headers)
            self.assertEqual(destination.read_bytes(), b"video bytes")
        self.assertIn(
            "Bearer secret-token",
            opener.open.call_args.args[0].headers["Authorization"],
        )


if __name__ == "__main__":
    unittest.main()
