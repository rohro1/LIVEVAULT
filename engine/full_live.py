import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from drive_admin import dashboard_request, delete_recording
from record import (
    DRIVE_API,
    drive_accounts,
    drive_upload,
    notify_dashboard,
    probe_duration,
    refresh_token,
)

MAX_TOTAL_BYTES = 6 * 1024 ** 3
FULL_SUFFIX = " - Full.mp4"
TOKEN_REUSE_SECONDS = 40 * 60


def download_part(file_id, token, destination):
    query = urllib.parse.urlencode({"alt": "media", "supportsAllDrives": "true"})
    url = f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?{query}"
    request = urllib.request.Request(
        url, headers={"Authorization": f"Bearer {token}", "User-Agent": "LIVEVAULT/1.0"}
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response, open(destination, "wb") as out:
            while chunk := response.read(1024 * 1024):
                out.write(chunk)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"Google Drive part download failed (HTTP {exc.code})") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"Google Drive part download failed ({exc.reason.__class__.__name__})"
        ) from None


def release_lock(username, stamp):
    try:
        dashboard_request(
            "/api/internal/full-live/release",
            method="POST",
            body={"username": username, "started_at": stamp},
        )
    except (RuntimeError, ValueError, OSError) as exc:
        print(f"WARNING: could not release the build lock ({type(exc).__name__})")


def build_full(username, stamp):
    query = urllib.parse.urlencode({"username": username, "started_at": stamp})
    session = dashboard_request("/api/internal/full-live/session?" + query)
    by_number = {}
    for part in session.get("parts", []):
        by_number.setdefault(part["part_number"], part)
    parts = [by_number[number] for number in sorted(by_number)]
    if not parts:
        raise RuntimeError("No uploaded parts were found for this session")
    total = sum(int(part["file_size"]) for part in parts)
    if total > MAX_TOTAL_BYTES:
        raise RuntimeError("This session is too large to join on a GitHub runner (over 6 GB)")
    accounts = {account["name"]: account for account in drive_accounts()}
    tokens = {}
    with tempfile.TemporaryDirectory(prefix="livevault-full-") as temp_dir:
        directory = Path(temp_dir)
        names = []
        for index, part in enumerate(parts, 1):
            account_name = part.get("drive_account") or next(iter(accounts))
            account = accounts.get(account_name)
            if not account:
                raise RuntimeError(f"Drive account {account_name} is not configured")
            cached = tokens.get(account_name)
            if not cached or time.monotonic() - cached[1] > TOKEN_REUSE_SECONDS:
                cached = (refresh_token(account), time.monotonic())
                tokens[account_name] = cached
            target = directory / f"p{index:04d}.mp4"
            download_part(part["drive_id"], cached[0], target)
            names.append(target.name)
            print(f"RESULT: downloaded part {int(part['part_number']):03d} ({index}/{len(parts)})")
        (directory / "list.txt").write_text("".join(f"file '{name}'\n" for name in names))
        output = directory / "full.mp4"
        result = subprocess.run(
            [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-nostdin",
                "-f", "concat", "-safe", "0", "-i", str(directory / "list.txt"),
                "-c", "copy", "-movflags", "+faststart", str(output),
            ],
            capture_output=True, text=True, check=False,
        )
        if result.returncode != 0 or not output.is_file() or output.stat().st_size <= 0:
            raise RuntimeError("FFmpeg could not join the recording parts")
        for name in names:
            (directory / name).unlink(missing_ok=True)
        duration = probe_duration(output)
        room_id = parts[0]["room_id"]
        filename = f"{username}_{room_id}_{stamp}{FULL_SUFFIX}"
        verified = drive_upload(output, filename, username, stamp)
        notify_dashboard(username, room_id, stamp, 1, filename, duration, verified)
        print("RESULT: full recording uploaded and verified in Google Drive")
    for old in session.get("full", []):
        if old.get("drive_id") == verified["id"]:
            continue
        account = accounts.get(old.get("drive_account"))
        if not account:
            continue
        try:
            delete_recording(old["drive_id"], refresh_token(account))
        except (RuntimeError, ValueError, OSError):
            print("WARNING: could not remove the previous Full file; it will expire on its own")


def main():
    if len(sys.argv) != 3:
        raise RuntimeError("Usage: full_live.py USERNAME STARTED_AT")
    username, stamp = sys.argv[1], sys.argv[2]
    if not re.fullmatch(r"[a-z0-9._]{1,24}", username) or not re.fullmatch(r"\d{8}_\d{6}", stamp):
        raise ValueError("Invalid username or session stamp")
    try:
        build_full(username, stamp)
    finally:
        release_lock(username, stamp)


if __name__ == "__main__":
    main()
