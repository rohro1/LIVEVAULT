import datetime
import hashlib
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.error
import urllib.request
from pathlib import Path

from record import (
    APIError,
    DRIVE_API,
    DRIVE_FOLDER_MIME,
    GitHubStorageError,
    NetworkError,
    api_request,
    drive_accounts,
    drive_children,
    drive_folders,
    drive_upload,
    ensure_drive_folder,
    held_upload,
    notify_dashboard,
    recording_folder_id,
    refresh_token,
)
from github_storage import (
    MAX_ASSET_BYTES,
    delete_release_asset,
    download_release_asset,
)


class DriveFileUnavailable(RuntimeError):
    pass


def dashboard_request(path, method="GET", body=None):
    endpoint = os.environ.get("DASHBOARD_API_URL", "").rstrip("/")
    token = os.environ.get("DASHBOARD_API_TOKEN", "")
    if not endpoint or not token:
        raise RuntimeError("Dashboard integration is not configured")
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }
    status, _, raw = api_request(
        endpoint + path,
        method=method,
        headers=headers,
        body=json.dumps(body).encode() if body is not None else None,
    )
    if status not in {200, 201, 202, 204}:
        raise RuntimeError(f"Dashboard request failed (HTTP {status})")
    return json.loads(raw) if raw else {}


def drive_file(file_id, token):
    query = urllib.parse.urlencode({
        "fields": "id,name,mimeType,size,trashed,parents,videoMediaMetadata",
        "supportsAllDrives": "true",
    })
    url = f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?{query}"
    status, _, raw = api_request(
        url,
        headers={"Authorization": f"Bearer {token}"},
    )
    if status != 200:
        raise RuntimeError(f"Google Drive metadata request failed (HTTP {status})")
    return json.loads(raw)


def verify_drive_file_across_accounts(file_id):
    if not isinstance(file_id, str) or not re.fullmatch(
        r"[A-Za-z0-9_-]{10,200}", file_id
    ):
        raise ValueError("Invalid Google Drive file ID")

    accounts = drive_accounts()
    unavailable = []
    failures = []
    found = False
    for account in accounts:
        account_name = account["name"]
        try:
            metadata = drive_file(file_id, refresh_token(account))
        except APIError as error:
            if error.status_code == 404:
                unavailable.append(account_name)
                print(f"RESULT: file not visible in Drive account={account_name} (HTTP 404)")
                continue
            failures.append(account_name)
            print(
                f"WARNING: could not check Drive account={account_name} "
                f"(HTTP {error.status_code})"
            )
            continue
        except (NetworkError, OSError, RuntimeError, ValueError) as error:
            failures.append(account_name)
            print(
                f"WARNING: could not check Drive account={account_name} "
                f"({type(error).__name__})"
            )
            continue

        if metadata.get("id") != file_id:
            failures.append(account_name)
            print(f"WARNING: Drive account={account_name} returned a mismatched file ID")
            continue
        found = True
        print(
            f"RESULT: file visible in Drive account={account_name}; "
            f"name={metadata.get('name', 'unknown')}; "
            f"size_bytes={metadata.get('size', 'unknown')}; "
            f"trashed={str(bool(metadata.get('trashed', False))).lower()}"
        )

    if failures:
        raise RuntimeError(
            f"Drive verification incomplete for {len(failures)} configured account(s)"
        )
    if unavailable and len(unavailable) == len(accounts):
        print(
            "RESULT: file is not visible in any configured Drive account. "
            "HTTP 404 cannot distinguish deletion from missing access."
        )
    return found

def livevault_drive_recordings(token, drive_account):
    recording_pattern = re.compile(
        r"^(?P<username>[a-z0-9._]{1,24})_(?P<room_id>.+)_"
        r"(?P<started_at>\d{8}_\d{6})_part(?P<part_number>\d{3,})\.mp4$"
    )
    pending = [
        folder["id"]
        for folder in drive_folders("LIVEVAULT", None, token)
        if isinstance(folder.get("id"), str)
    ]
    seen_folders = set()
    recordings = {}
    while pending:
        folder_id = pending.pop()
        if folder_id in seen_folders:
            continue
        seen_folders.add(folder_id)
        for item in drive_children(folder_id, token):
            file_id = item.get("id")
            name = item.get("name")
            if not isinstance(file_id, str) or not re.fullmatch(
                r"[A-Za-z0-9_-]{10,200}", file_id
            ):
                continue
            if item.get("mimeType") == DRIVE_FOLDER_MIME:
                pending.append(file_id)
                continue
            if not isinstance(name, str):
                continue
            match = recording_pattern.fullmatch(name)
            if not match:
                continue
            details = match.groupdict()
            started_at = details["started_at"]
            try:
                datetime.datetime.strptime(started_at, "%Y%m%d_%H%M%S")
            except ValueError:
                continue
            recordings[file_id] = {
                "drive_id": file_id,
                "username": details["username"],
                "room_id": details["room_id"],
                "started_at": started_at,
                "part_number": int(details["part_number"]),
                "filename": name,
                "drive_account": drive_account,
            }
    return [recordings[file_id] for file_id in sorted(recordings)]


def probe_drive_duration(file_id, token):
    query = urllib.parse.urlencode({
        "alt": "media",
        "supportsAllDrives": "true",
    })
    url = f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?{query}"
    request = urllib.request.Request(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": "LIVEVAULT/1.0",
        },
    )
    try:
        with tempfile.NamedTemporaryFile(suffix=".mp4") as video:
            with urllib.request.urlopen(request, timeout=90) as response:
                while chunk := response.read(1024 * 1024):
                    video.write(chunk)
            video.flush()
            return probe_video_duration(video.name)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"Google Drive video download failed (HTTP {exc.code})") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(
            f"Google Drive video download failed ({exc.reason.__class__.__name__})"
        ) from None


def probe_video_duration(path):
    try:
        result = subprocess.run(
            [
                "ffprobe",
                "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )
    except FileNotFoundError:
        raise RuntimeError("ffprobe is not installed") from None
    except subprocess.TimeoutExpired:
        raise RuntimeError("Google Drive video duration probe timed out") from None
    if result.returncode:
        raise RuntimeError("ffprobe could not read the Google Drive video")
    try:
        duration_seconds = float(result.stdout.strip())
    except ValueError:
        raise RuntimeError("ffprobe returned an invalid video duration") from None
    if not math.isfinite(duration_seconds) or duration_seconds <= 0:
        raise RuntimeError("ffprobe returned an invalid video duration")
    return duration_seconds


def backfill_durations(token, drive_account="drive1"):
    updated = 0
    unavailable = 0
    checked = 0
    after = None
    while True:
        parameters = {"drive_account": drive_account}
        if after:
            parameters["after"] = after
        path = "/api/internal/recordings/missing-duration?" + urllib.parse.urlencode(parameters)
        recordings = dashboard_request(path).get("recordings", [])
        if not recordings:
            break
        checked += len(recordings)
        for recording in recordings:
            try:
                metadata = drive_file(recording["drive_id"], token)
                if (
                    metadata.get("id") != recording["drive_id"]
                    or metadata.get("name") != recording["filename"]
                    or metadata.get("trashed", False)
                ):
                    unavailable += 1
                    print(
                        f"WARNING: Drive file did not match the dashboard recording: "
                        f"{recording['filename']}"
                    )
                    continue
                try:
                    duration_ms = int(
                        metadata.get("videoMediaMetadata", {}).get("durationMillis", 0)
                    )
                except (TypeError, ValueError):
                    duration_ms = 0
                duration_seconds = (
                    duration_ms / 1000
                    if duration_ms > 0
                    else probe_drive_duration(recording["drive_id"], token)
                )
                dashboard_request(
                    "/api/internal/recordings/"
                    + urllib.parse.quote(recording["drive_id"], safe=""),
                    method="PATCH",
                    body={"duration_seconds": duration_seconds},
                )
                updated += 1
            except (
                APIError,
                KeyError,
                OSError,
                TypeError,
                ValueError,
                RuntimeError,
                subprocess.SubprocessError,
            ) as exc:
                unavailable += 1
                print(f"WARNING: could not fetch duration for a recording ({exc})")
        if len(recordings) < 200:
            break
        after = recordings[-1]["drive_id"]
    print(
        f"RESULT: duration backfill complete; updated={updated}; "
        f"unavailable={unavailable}; checked={checked}"
    )


def trash_empty_folder(folder, name, parent_id, token):
    folder_id = folder.get("id")
    if (
        not isinstance(folder_id, str)
        or not re.fullmatch(r"[A-Za-z0-9_-]+", folder_id)
        or folder.get("name") != name
        or folder.get("mimeType") != DRIVE_FOLDER_MIME
        or folder.get("trashed", False)
        or parent_id not in folder.get("parents", [])
    ):
        raise RuntimeError("Refusing to remove an unverified Drive folder")
    if drive_children(folder_id, token):
        return False
    query = urllib.parse.urlencode({
        "supportsAllDrives": "true",
        "fields": "id,name,mimeType,parents,trashed",
    })
    url = f"{DRIVE_API}/files/{urllib.parse.quote(folder_id, safe='')}?{query}"
    status, _, raw = api_request(
        url,
        method="PATCH",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        body=json.dumps({"trashed": True}).encode(),
    )
    if status != 200:
        raise RuntimeError(f"Google Drive duplicate folder cleanup failed (HTTP {status})")
    updated = json.loads(raw)
    if (
        updated.get("id") != folder_id
        or updated.get("name") != name
        or updated.get("mimeType") != DRIVE_FOLDER_MIME
        or parent_id not in updated.get("parents", [])
        or updated.get("trashed") is not True
    ):
        raise RuntimeError("Google Drive duplicate folder cleanup was not verified")
    return True


def move_drive_item(item, source_id, destination_id, token):
    item_id = item.get("id")
    parents = item.get("parents")
    if (
        not isinstance(item_id, str)
        or not re.fullmatch(r"[A-Za-z0-9_-]+", item_id)
        or not isinstance(item.get("name"), str)
        or not item.get("name")
        or item.get("trashed", False)
        or not isinstance(parents, list)
        or not all(isinstance(parent, str) for parent in parents)
        or not isinstance(source_id, str)
        or not re.fullmatch(r"[A-Za-z0-9_-]+", source_id)
        or source_id not in parents
        or not isinstance(destination_id, str)
        or not re.fullmatch(r"[A-Za-z0-9_-]+", destination_id)
        or source_id == destination_id
    ):
        raise RuntimeError("Refusing to move an unverified Drive item")
    parameters = {
        "supportsAllDrives": "true",
        "fields": "id,name,mimeType,parents,trashed",
    }
    if destination_id not in parents:
        parameters["addParents"] = destination_id
    parameters["removeParents"] = source_id
    url = (
        f"{DRIVE_API}/files/{urllib.parse.quote(item_id, safe='')}?"
        f"{urllib.parse.urlencode(parameters)}"
    )
    status, _, raw = api_request(
        url,
        method="PATCH",
        headers={"Authorization": f"Bearer {token}"},
    )
    if status != 200:
        raise RuntimeError(f"Google Drive item move failed (HTTP {status})")
    updated = json.loads(raw)
    if (
        updated.get("id") != item_id
        or updated.get("name") != item["name"]
        or updated.get("trashed", False)
        or source_id in updated.get("parents", [])
        or destination_id not in updated.get("parents", [])
    ):
        raise RuntimeError("Google Drive item move did not pass verification")


def is_date_folder(name):
    if not isinstance(name, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", name):
        return False
    try:
        datetime.datetime.strptime(name, "%Y-%m-%d")
    except ValueError:
        return False
    return True


def consolidate_drive_folders(token, dashboard_usernames, recording_usernames):
    roots = drive_folders("LIVEVAULT", None, token)
    if not roots:
        ensure_drive_folder("LIVEVAULT", token)
        roots = drive_folders("LIVEVAULT", None, token)
        if not roots:
            raise RuntimeError("Google Drive root folder creation failed")
    root_id = roots[0]["id"]
    if not isinstance(root_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", root_id):
        raise RuntimeError("Google Drive returned an invalid LIVEVAULT folder")

    folders_by_root = {}
    usernames = set(dashboard_usernames)
    retained_usernames = usernames | set(recording_usernames)
    usernames.update(recording_usernames)
    for root in roots:
        root_folder_id = root.get("id")
        if not isinstance(root_folder_id, str):
            raise RuntimeError("Google Drive returned an invalid LIVEVAULT folder")
        children = drive_children(root_folder_id, token)
        user_folders = [
            item for item in children
            if item.get("mimeType") == DRIVE_FOLDER_MIME
            and isinstance(item.get("name"), str)
            and re.fullmatch(r"[a-z0-9._]{1,24}", item["name"])
        ]
        folders_by_root[root_folder_id] = user_folders
        usernames.update(item["name"] for item in user_folders)

    duplicate_folders_trashed = 0
    duplicate_folders_retained = 0
    orphan_folders_trashed = 0
    orphan_folders_retained = 0
    for username in sorted(usernames):
        if not re.fullmatch(r"[a-z0-9._]{1,24}", username):
            raise ValueError("Dashboard returned an invalid TikTok username")
        canonical_user_id = ensure_drive_folder(username, token, root_id)
        user_folders = [
            folder
            for root_folders in folders_by_root.values()
            for folder in root_folders
            if folder.get("name") == username
        ]
        if not any(folder.get("id") == canonical_user_id for folder in user_folders):
            canonical_user = next(
                (folder for folder in drive_children(root_id, token)
                 if folder.get("id") == canonical_user_id),
                None,
            )
            if not canonical_user:
                raise RuntimeError("Google Drive canonical account folder was not found")
            user_folders.append(canonical_user)
        date_folders = [
            (user_folder, date_folder)
            for user_folder in user_folders
            for date_folder in drive_children(user_folder["id"], token)
            if date_folder.get("mimeType") == DRIVE_FOLDER_MIME
            and is_date_folder(date_folder.get("name"))
        ]
        date_names = sorted({folder["name"] for _, folder in date_folders})
        for date_name in date_names:
            canonical_date_id = ensure_drive_folder(
                date_name, token, canonical_user_id
            )
            matching_dates = [
                folder for _, folder in date_folders
                if folder.get("name") == date_name
            ]
            for duplicate in matching_dates:
                duplicate_id = duplicate.get("id")
                if duplicate_id == canonical_date_id:
                    continue
                for child in drive_children(duplicate_id, token):
                    move_drive_item(child, duplicate_id, canonical_date_id, token)
                if trash_empty_folder(
                    duplicate, date_name, duplicate.get("parents", [None])[0], token
                ):
                    duplicate_folders_trashed += 1
                else:
                    duplicate_folders_retained += 1

        for duplicate_user in user_folders:
            duplicate_user_id = duplicate_user.get("id")
            if duplicate_user_id == canonical_user_id:
                continue
            if trash_empty_folder(
                duplicate_user,
                username,
                duplicate_user.get("parents", [None])[0],
                token,
            ):
                duplicate_folders_trashed += 1
            else:
                duplicate_folders_retained += 1

        if username not in retained_usernames:
            canonical_user = next(
                (folder for folder in drive_children(root_id, token)
                 if folder.get("id") == canonical_user_id),
                None,
            )
            if not canonical_user:
                raise RuntimeError("Google Drive canonical account folder was not found")
            for date_folder in drive_children(canonical_user_id, token):
                if (
                    date_folder.get("mimeType") == DRIVE_FOLDER_MIME
                    and is_date_folder(date_folder.get("name"))
                ):
                    if trash_empty_folder(
                        date_folder,
                        date_folder["name"],
                        canonical_user_id,
                        token,
                    ):
                        orphan_folders_trashed += 1
                    else:
                        orphan_folders_retained += 1
            if trash_empty_folder(canonical_user, username, root_id, token):
                orphan_folders_trashed += 1
            else:
                orphan_folders_retained += 1

    for duplicate_root in roots:
        if duplicate_root.get("id") == root_id:
            continue
        if trash_empty_folder(
            duplicate_root,
            "LIVEVAULT",
            "root",
            token,
        ):
            duplicate_folders_trashed += 1
        else:
            duplicate_folders_retained += 1

    return (
        duplicate_folders_trashed,
        duplicate_folders_retained,
        orphan_folders_trashed,
        orphan_folders_retained,
    )


def organize_recordings(token, drive_account="drive1"):
    moved = 0
    already_organized = 0
    unavailable = 0
    checked = 0
    duplicate_folders_trashed = 0
    duplicate_folders_retained = 0
    orphan_folders_trashed = 0
    orphan_folders_retained = 0
    recording_usernames = set()
    folder_cache = {}
    account_response = dashboard_request("/api/internal/accounts")
    dashboard_usernames = account_response.get("usernames", [])
    if (
        not isinstance(dashboard_usernames, list)
        or any(
            not isinstance(username, str)
            or not re.fullmatch(r"[a-z0-9._]{1,24}", username)
            for username in dashboard_usernames
        )
    ):
        raise RuntimeError("Dashboard returned an invalid account list")
    after = None
    while True:
        parameters = {"drive_account": drive_account}
        if after:
            parameters["after"] = after
        path = "/api/internal/recordings/organize?" + urllib.parse.urlencode(parameters)
        recordings = dashboard_request(path).get("recordings", [])
        if not isinstance(recordings, list):
            raise RuntimeError("Dashboard returned an invalid recording list")
        if not recordings:
            break
        checked += len(recordings)
        for recording in recordings:
            try:
                file_id = recording["drive_id"]
                username = recording["username"]
                started_at = recording["started_at"]
                filename = recording["filename"]
                if (
                    not isinstance(file_id, str)
                    or not re.fullmatch(r"[A-Za-z0-9_-]{10,200}", file_id)
                    or not isinstance(username, str)
                    or not isinstance(started_at, str)
                    or not isinstance(filename, str)
                    or not filename
                ):
                    raise ValueError("Invalid dashboard recording metadata")
                metadata = drive_file(file_id, token)
            except APIError as exc:
                if exc.status_code == 404:
                    unavailable += 1
                    print("WARNING: a known Drive recording is no longer available")
                    continue
                raise
            if (
                metadata.get("id") != file_id
                or metadata.get("name") != filename
                or metadata.get("trashed", False)
            ):
                unavailable += 1
                print("WARNING: a Drive file did not match its dashboard recording")
                continue
            destination = recording_folder_id(
                username, started_at, token, folder_cache
            )
            recording_usernames.add(username)
            parents = metadata.get("parents", [])
            if destination in parents:
                already_organized += 1
                continue
            parameters = {
                "addParents": destination,
                "supportsAllDrives": "true",
                "fields": "id,name,parents,trashed",
            }
            old_parents = [parent for parent in parents if parent != destination]
            if old_parents:
                parameters["removeParents"] = ",".join(old_parents)
            url = (
                f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?"
                f"{urllib.parse.urlencode(parameters)}"
            )
            status, _, raw = api_request(
                url,
                method="PATCH",
                headers={"Authorization": f"Bearer {token}"},
            )
            if status != 200:
                raise RuntimeError(f"Google Drive move failed (HTTP {status})")
            updated = json.loads(raw)
            if (
                updated.get("id") != file_id
                or updated.get("name") != filename
                or updated.get("trashed", False)
                or destination not in updated.get("parents", [])
            ):
                raise RuntimeError("Google Drive move did not pass verification")
            moved += 1
        if len(recordings) < 200:
            break
        after = recordings[-1]["drive_id"]
    (
        duplicate_folders_trashed,
        duplicate_folders_retained,
        orphan_folders_trashed,
        orphan_folders_retained,
    ) = (
        consolidate_drive_folders(
            token,
            dashboard_usernames,
            sorted(recording_usernames),
        )
    )
    if duplicate_folders_retained or orphan_folders_retained:
        print(
            "WARNING: Drive folders with remaining contents were "
            "preserved for manual review"
        )
    print(
        "RESULT: Drive organization complete; "
        f"moved={moved}; already_organized={already_organized}; "
        f"unavailable={unavailable}; checked={checked}; "
        f"duplicate_folders_trashed={duplicate_folders_trashed}; "
        f"duplicate_folders_retained={duplicate_folders_retained}; "
        f"empty_orphan_folders_trashed={orphan_folders_trashed}; "
        f"orphan_folders_retained={orphan_folders_retained}"
    )


def delete_recording(file_id, token, recording=None):
    if not re.fullmatch(r"[A-Za-z0-9_-]{10,200}", file_id):
        raise ValueError("Invalid Google Drive file ID")
    path = "/api/internal/recordings/" + urllib.parse.quote(file_id, safe="")
    record = recording if recording is not None else dashboard_request(path)
    if record.get("drive_id") != file_id or not record.get("filename"):
        raise RuntimeError("Recording metadata did not match the requested Drive file")
    try:
        metadata = drive_file(file_id, token)
    except APIError as exc:
        if exc.status_code != 404:
            raise
        print("WARNING: Google Drive file was already missing; removing its dashboard row")
    else:
        if metadata.get("id") != file_id or metadata.get("name") != record["filename"]:
            raise RuntimeError("Google Drive file did not match the recording metadata")
        if metadata.get("trashed", False):
            print("WARNING: Google Drive file was already in the trash")
        else:
            url = f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?supportsAllDrives=true"
            status, _, _ = api_request(
                url,
                method="DELETE",
                headers={"Authorization": f"Bearer {token}"},
            )
            if status not in {200, 204}:
                raise RuntimeError(f"Google Drive deletion failed (HTTP {status})")
    dashboard_request(path, method="DELETE")
    print(f"RESULT: recording deleted from Google Drive and dashboard: {record['filename']}")


def download_drive_recording(file_id, token, destination):
    query = urllib.parse.urlencode({"alt": "media", "supportsAllDrives": "true"})
    request = urllib.request.Request(
        f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?{query}",
        headers={
            "Authorization": f"Bearer {token}",
            "User-Agent": "LIVEVAULT/1.0",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=1800) as response:
            with open(destination, "wb") as target:
                while chunk := response.read(1024 * 1024):
                    target.write(chunk)
    except urllib.error.HTTPError as error:
        raise RuntimeError(
            f"Google Drive video download failed (HTTP {error.code})"
        ) from None
    except urllib.error.URLError as error:
        raise RuntimeError(
            f"Google Drive video download failed ({error.reason.__class__.__name__})"
        ) from None


def recording_identity(recording):
    return (
        recording.get("username"),
        recording.get("room_id"),
        recording.get("started_at"),
        recording.get("part_number"),
    )


def recordings_by_identity(recordings):
    grouped = {}
    for recording in recordings:
        grouped.setdefault(recording_identity(recording), []).append(recording)
    return grouped


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        while chunk := source.read(1024 * 1024):
            digest.update(chunk)
    return digest.digest()


def transfer_drive_recording_to_github(
    file_id,
    mode,
    recording=None,
    token=None,
    held_by_identity=None,
):
    if mode not in {"copy", "move"}:
        raise ValueError("Transfer mode must be copy or move")
    if not re.fullmatch(r"[A-Za-z0-9_-]{10,200}", file_id):
        raise ValueError("Invalid Google Drive file ID")
    if recording is None:
        for account in drive_accounts():
            candidate_token = refresh_token(account)
            recording = next(
                (
                    candidate
                    for candidate in livevault_drive_recordings(
                        candidate_token, account["name"]
                    )
                    if candidate["drive_id"] == file_id
                ),
                None,
            )
            if recording is not None:
                token = candidate_token
                break
        if recording is None:
            raise RuntimeError("Drive file was not found in a LIVEVAULT folder")
    if recording.get("drive_id") != file_id:
        raise RuntimeError("Drive recording did not match the requested file")
    if token is None:
        account_name = recording.get("drive_account") or "drive1"
        account = next(
            (candidate for candidate in drive_accounts() if candidate["name"] == account_name),
            None,
        )
        if not account:
            raise RuntimeError(f"Drive account {account_name} is not configured")
        token = refresh_token(account)
    try:
        metadata = drive_file(file_id, token)
    except APIError as error:
        if error.status_code != 404:
            raise
        raise DriveFileUnavailable(
            "Google Drive file is not visible to the selected account"
        ) from error
    if (
        metadata.get("id") != file_id
        or metadata.get("name") != recording.get("filename")
        or metadata.get("trashed", False)
    ):
        raise RuntimeError("Google Drive file did not match its recording metadata")
    try:
        expected_size = int(metadata.get("size", 0))
    except (TypeError, ValueError):
        expected_size = 0
    if expected_size <= 0:
        raise RuntimeError("Google Drive did not report a valid video size")
    if expected_size > MAX_ASSET_BYTES:
        raise GitHubStorageError(
            "This recording exceeds GitHub's 2 GiB per-file limit; "
            "the Drive original was left untouched"
        )

    if held_by_identity is None:
        held_by_identity = recordings_by_identity(
            dashboard_request("/api/internal/held").get("held", [])
        )
    with tempfile.TemporaryDirectory(prefix="livevault-drive-to-github-") as temp_dir:
        path = Path(temp_dir) / recording["filename"]
        download_drive_recording(file_id, token, path)
        if path.stat().st_size != expected_size:
            raise RuntimeError("Downloaded Drive video size did not match its metadata")
        source_digest = file_sha256(path)
        for held in held_by_identity.get(recording_identity(recording), []):
            if int(held.get("file_size", 0)) != expected_size:
                continue
            existing_path = Path(temp_dir) / "existing-github-copy.mp4"
            download_release_asset(int(held["asset_id"]), existing_path)
            if (
                existing_path.stat().st_size == expected_size
                and file_sha256(existing_path) == source_digest
            ):
                print(
                    f"RESULT: verified matching GitHub copy already exists "
                    f"for {recording['filename']}"
                )
                if mode == "move":
                    delete_recording(file_id, token, recording)
                return
        duration_seconds = None
        video_metadata = metadata.get("videoMediaMetadata")
        if isinstance(video_metadata, dict):
            try:
                duration_millis = float(video_metadata.get("durationMillis", 0))
                if math.isfinite(duration_millis) and duration_millis > 0:
                    duration_seconds = duration_millis / 1000
            except (TypeError, ValueError):
                pass
        if duration_seconds is None:
            duration_seconds = probe_video_duration(path)
        held_upload(
            path,
            recording["filename"],
            recording["username"],
            recording["room_id"],
            recording["started_at"],
            recording["part_number"],
            duration_seconds,
            reason="Copied from Google Drive",
        )

    if mode == "move":
        delete_recording(file_id, token, recording)
    print(f"RESULT: recording transferred from Drive to GitHub ({mode})")


def transfer_all_drive_recordings_to_github(mode):
    if mode not in {"copy", "move"}:
        raise ValueError("Transfer mode must be copy or move")
    held = dashboard_request("/api/internal/held").get("held", [])
    held_by_identity = recordings_by_identity(held)
    transferred = 0
    failed = 0
    checked = 0

    for account in drive_accounts():
        account_name = account["name"]
        print(f"RESULT: starting Drive-to-GitHub migration for {account_name} ({mode})")
        try:
            token = refresh_token(account)
        except (APIError, NetworkError, OSError, RuntimeError, ValueError) as error:
            failed += 1
            print(
                f"WARNING: Drive account {account_name} could not be opened; "
                f"its recordings were not changed ({type(error).__name__})"
            )
            continue

        recordings = livevault_drive_recordings(token, account_name)
        for recording in recordings:
            checked += 1
            file_id = recording["drive_id"]
            try:
                transfer_drive_recording_to_github(
                    file_id,
                    mode,
                    recording=recording,
                    token=token,
                    held_by_identity=held_by_identity,
                )
                transferred += 1
            except (
                APIError,
                GitHubStorageError,
                KeyError,
                NetworkError,
                OSError,
                RuntimeError,
                TypeError,
                ValueError,
            ) as error:
                failed += 1
                filename = recording.get("filename", "unidentified recording")
                print(
                    f"WARNING: could not transfer {filename} from "
                    f"{account_name}; source remains in Drive ({error})"
                )

    print(
        f"RESULT: Drive-to-GitHub migration complete; mode={mode}; "
        f"processed={checked}; transferred_or_verified={transferred}; failed={failed}"
    )
    if failed:
        raise RuntimeError(
            f"{failed} Drive recording(s) could not be transferred; "
            "failed source files were left in Drive. See warnings above."
        )


def transfer_drive_recordings_batch(drive_account, after, max_recordings, mode):
    if mode not in {"copy", "move"}:
        raise ValueError("Transfer mode must be copy or move")
    if not isinstance(max_recordings, int) or not 1 <= max_recordings <= 100:
        raise ValueError("Batch size must be from 1 to 100 recordings")
    if after and not re.fullmatch(r"[A-Za-z0-9_-]{10,200}", after):
        raise ValueError("Invalid Drive recording cursor")

    account = next(
        (candidate for candidate in drive_accounts() if candidate["name"] == drive_account),
        None,
    )
    if not account:
        raise ValueError(f"Drive account {drive_account} is not configured")

    held_by_identity = recordings_by_identity(
        dashboard_request("/api/internal/held").get("held", [])
    )
    token = refresh_token(account)
    recordings = livevault_drive_recordings(token, drive_account)
    if after:
        recordings = [
            recording for recording in recordings if recording["drive_id"] > after
        ]

    cursor = after
    processed = 0
    skipped_too_large = []
    skipped_missing = []
    failed = False
    checked = 0
    for recording in recordings[:max_recordings]:
        file_id = recording["drive_id"]
        try:
            transfer_drive_recording_to_github(
                file_id,
                mode,
                recording=recording,
                token=token,
                held_by_identity=held_by_identity,
            )
        except DriveFileUnavailable:
            try:
                visible_in_another_account = verify_drive_file_across_accounts(file_id)
            except (
                APIError,
                NetworkError,
                OSError,
                RuntimeError,
                TypeError,
                ValueError,
            ):
                failed = True
                print(
                    f"WARNING: could not verify missing recording "
                    f"{recording.get('filename', 'unidentified recording')} "
                    f"across configured Drive accounts; failed Drive ID={file_id or 'unknown'}"
                )
                break
            if visible_in_another_account:
                failed = True
                print(
                    f"WARNING: recording is visible in another configured Drive account; "
                    f"check its dashboard account assignment before retrying; "
                    f"failed Drive ID={file_id}"
                )
                break
            skipped_missing.append(file_id)
            cursor = file_id
            checked += 1
            print(
                f"WARNING: skipped recording not visible in any configured Drive account "
                f"({recording.get('filename', 'unidentified recording')}); "
                "dashboard entry was left unchanged"
            )
            continue
        except (
            APIError,
            GitHubStorageError,
            KeyError,
            NetworkError,
            OSError,
            RuntimeError,
            TypeError,
            ValueError,
        ) as error:
            if (
                isinstance(error, GitHubStorageError)
                and "exceeds GitHub's 2 GiB per-file limit" in str(error)
                and isinstance(file_id, str)
            ):
                skipped_too_large.append(file_id)
                cursor = file_id
                checked += 1
                print(
                    f"WARNING: skipped oversized recording "
                    f"{recording.get('filename', 'unidentified recording')}; "
                    "the source remains in Drive"
                )
                continue
            failed = True
            error_detail = (
                f"HTTP {error.status_code}"
                if isinstance(error, APIError)
                else type(error).__name__
            )
            print(
                f"WARNING: batch stopped at {recording.get('filename', 'unidentified recording')} "
                f"({error_detail}); failed Drive ID={file_id or 'unknown'}; "
                "source remains in Drive"
            )
            break
        cursor = file_id
        processed += 1
        checked += 1

    has_more = failed or len(recordings) > checked
    print(
        f"RESULT: batch complete; account={drive_account}; mode={mode}; "
        f"transferred_or_verified={processed}; "
        f"skipped_oversized={len(skipped_too_large)}; "
        f"skipped_missing={len(skipped_missing)}; "
        f"has_more={str(has_more).lower()}; "
        f"NEXT_DRIVE_ID={cursor or '(start)'}"
    )
    if failed:
        raise RuntimeError(
            "Drive-to-GitHub batch stopped on a failed recording. Resume from the "
            "reported NEXT_DRIVE_ID; the failed source was left in Drive."
        )


def transfer_held_recordings_to_drive(held_id=None, mode="move"):
    if mode not in {"copy", "move"}:
        raise ValueError("Transfer mode must be copy or move")
    if held_id is not None and not re.fullmatch(r"held_[0-9a-f]{24}", held_id):
        raise ValueError("Invalid held recording ID")
    items = dashboard_request("/api/internal/held").get("held", [])
    if held_id:
        items = [item for item in items if item.get("id") == held_id]
        if not items:
            print("RESULT: held recording no longer exists")
            return
    transferred = 0
    failed = 0
    for item in items:
        try:
            asset_id = int(item["asset_id"])
            with tempfile.TemporaryDirectory(prefix="livevault-held-to-drive-") as temp_dir:
                path = Path(temp_dir) / item["filename"]
                download_release_asset(asset_id, path)
                if path.stat().st_size != item["file_size"]:
                    raise RuntimeError("Downloaded GitHub video size did not match")
                verified = drive_upload(
                    path, item["filename"], item["username"], item["started_at"]
                )
                notify_dashboard(
                    item["username"],
                    item["room_id"],
                    item["started_at"],
                    item["part_number"],
                    item["filename"],
                    item["duration_seconds"],
                    verified,
                )
        except (
            APIError,
            GitHubStorageError,
            KeyError,
            NetworkError,
            OSError,
            RuntimeError,
            TypeError,
            ValueError,
        ) as error:
            failed += 1
            print(f"WARNING: could not transfer {item.get('filename', 'held video')}: {error}")
            continue

        if mode == "move":
            try:
                delete_release_asset(asset_id)
            except GitHubStorageError as error:
                failed += 1
                print(
                    f"WARNING: Drive upload succeeded but GitHub copy remains for "
                    f"{item['filename']}: {error}"
                )
                continue
            dashboard_request(
                "/api/internal/held/" + urllib.parse.quote(item["id"], safe=""),
                method="DELETE",
            )
        transferred += 1
        print(f"RESULT: transferred {item['filename']} from GitHub to Drive ({mode})")
    still_held = len(items) if mode == "copy" else len(items) - transferred
    print(
        f"RESULT: GitHub-to-Drive transfer complete; transferred={transferred}; "
        f"failed={failed}; still_held={still_held}"
    )
    if failed:
        raise RuntimeError(
            f"{failed} held recording(s) could not be fully transferred; "
            "see warnings above"
        )


def delete_held_recording(held_id):
    if not re.fullmatch(r"held_[0-9a-f]{24}", held_id):
        raise ValueError("Invalid held recording ID")
    items = dashboard_request("/api/internal/held").get("held", [])
    item = next((candidate for candidate in items if candidate.get("id") == held_id), None)
    if item is None:
        print("RESULT: held recording no longer exists")
        return
    delete_release_asset(int(item["asset_id"]))
    dashboard_request(
        "/api/internal/held/" + urllib.parse.quote(held_id, safe=""),
        method="DELETE",
    )
    print(f"RESULT: held recording deleted: {item['filename']}")


def fetch_storage_usage(token, account_name):
    status, _, raw = api_request(
        f"{DRIVE_API}/about?fields=storageQuota,user(displayName,emailAddress)",
        headers={"Authorization": f"Bearer {token}"},
    )
    if status != 200:
        raise RuntimeError(f"Google Drive storage lookup failed (HTTP {status})")
    about = json.loads(raw)
    quota = about.get("storageQuota", {})
    drive_user = about.get("user") or {}
    usage = int(quota.get("usage", 0))
    limit = quota.get("limit")  # absent entirely if unlimited
    endpoint = os.environ.get("DASHBOARD_API_URL", "").rstrip("/")
    dashboard_token = os.environ.get("DASHBOARD_API_TOKEN", "")
    if not endpoint or not dashboard_token:
        raise RuntimeError("Both dashboard URL and dashboard API token are required")
    print(f"::add-mask::{dashboard_token}")
    payload = {
        "account": account_name,
        "usage_bytes": usage,
        "limit_bytes": int(limit) if limit else None,
    }
    payload["account_email"] = drive_user.get("emailAddress")
    payload["account_name"] = drive_user.get("displayName")
    status, _, _ = api_request(
        endpoint + "/api/internal/drive-storage",
        method="POST",
        headers={
            "Authorization": f"Bearer {dashboard_token}",
            "Content-Type": "application/json",
        },
        body=json.dumps(payload).encode(),
    )
    if status not in {200, 202}:
        raise RuntimeError(f"Dashboard storage update failed (HTTP {status})")
    print(
        f"RESULT: [{account_name}] storage usage reported "
        f"({usage} of {limit or 'unlimited'} bytes)"
    )


def report_storage_error(account_name, error):
    endpoint = os.environ.get("DASHBOARD_API_URL", "").rstrip("/")
    dashboard_token = os.environ.get("DASHBOARD_API_TOKEN", "")
    if not endpoint or not dashboard_token:
        raise RuntimeError("Both dashboard URL and dashboard API token are required")
    if isinstance(error, APIError):
        detail = f"Google API returned HTTP {error.status_code}"
    elif isinstance(error, NetworkError):
        detail = "Google API network request failed"
    else:
        detail = "Google Drive account could not be checked"
    payload = {"account": account_name, "error": detail}
    status, _, _ = api_request(
        endpoint + "/api/internal/drive-storage",
        method="POST",
        headers={
            "Authorization": f"Bearer {dashboard_token}",
            "Content-Type": "application/json",
        },
        body=json.dumps(payload).encode(),
    )
    if status not in {200, 202}:
        raise RuntimeError(f"Dashboard storage update failed (HTTP {status})")
    print(f"WARNING: [{account_name}] {detail}")


def main():
    if len(sys.argv) not in {2, 3}:
        raise RuntimeError("Usage: drive_admin.py ACTION [DRIVE_ID]")
    action = sys.argv[1]
    drive_id = sys.argv[2] if len(sys.argv) == 3 else ""
    transfer_mode = os.environ.get("TRANSFER_MODE", "move")
    if action == "held-delete" and drive_id:
        delete_held_recording(drive_id)
        return
    if action == "held-to-drive":
        transfer_held_recordings_to_drive(drive_id or None, transfer_mode)
        return
    if action == "drive-verify" and drive_id:
        verify_drive_file_across_accounts(drive_id)
        return
    if action == "drive-to-github" and drive_id:
        transfer_drive_recording_to_github(drive_id, transfer_mode)
        return
    if action == "drive-to-github-all" and not drive_id:
        transfer_all_drive_recordings_to_github(transfer_mode)
        return
    if action == "drive-to-github-batch" and not drive_id:
        try:
            max_recordings = int(os.environ.get("MAX_RECORDINGS") or "10")
        except ValueError:
            raise ValueError("Batch size must be a whole number from 1 to 100") from None
        transfer_drive_recordings_batch(
            os.environ.get("DRIVE_ACCOUNT", "drive1"),
            os.environ.get("AFTER_DRIVE_ID", ""),
            max_recordings,
            transfer_mode,
        )
        return
    accounts = drive_accounts()
    accounts_by_name = {account["name"]: account for account in accounts}
    if action == "delete" and drive_id:
        recording = dashboard_request(
            "/api/internal/recordings/" + urllib.parse.quote(drive_id, safe="")
        )
        account_name = recording.get("drive_account") or accounts[0]["name"]
        account = accounts_by_name.get(account_name)
        if not account:
            raise RuntimeError(f"Drive account {account_name} is not configured")
        delete_recording(drive_id, refresh_token(account))
        return
    if action not in {"backfill-durations", "organize", "storage-usage"} or drive_id:
        raise ValueError("Unsupported Drive maintenance action")

    failures = []
    for account in accounts:
        account_name = account["name"]
        print(f"RESULT: running {action} for Drive account {account_name}")
        try:
            token = refresh_token(account)
            if action == "backfill-durations":
                backfill_durations(token, account_name)
            elif action == "organize":
                organize_recordings(token, account_name)
            else:
                fetch_storage_usage(token, account_name)
        except (APIError, NetworkError, OSError, RuntimeError, ValueError) as exc:
            failures.append(account_name)
            if action == "storage-usage":
                report_storage_error(account_name, exc)
            else:
                print(f"WARNING: {action} failed for Drive account {account_name}")
    if failures:
        raise RuntimeError(
            f"{action} failed for {len(failures)} configured Drive account(s)"
        )


if __name__ == "__main__":
    main()
