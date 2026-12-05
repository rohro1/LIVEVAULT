"""Copy recordings from Google Drive into GitHub releases, reporting live to the dashboard."""
import datetime as dt
import json
import os
import re
import signal
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://api.github.com"
UPLOADS = "https://uploads.github.com"
GOOGLE_TOKEN = "https://oauth2.googleapis.com/token"
DRIVE_API = "https://www.googleapis.com/drive/v3"
NAME_PATTERN = re.compile(r"^(.+)_(\d+)_(\d{8}_\d{6})_part(\d{3,})\.mp4$")
MAX_ASSET_BYTES = 2 * 1024 ** 3 - 1024
TIME_BUDGET_SECONDS = 330 * 60
CHUNK = 1024 * 1024
DEFAULT_RATE = 6 * 1024 * 1024
USER_AGENT = "LIVEVAULT/1.0"
DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder"
DRIVE_RECORDING_PATTERN = re.compile(
    r"^(?P<username>[a-z0-9._]{1,24})_(?P<room_id>.+)_"
    r"(?P<started_at>\d{8}_\d{6})_part(?P<part_number>\d{3,})\.mp4$"
)


class Cancelled(Exception):
    pass


class HttpFail(Exception):
    def __init__(self, code, detail=""):
        super().__init__(f"HTTP {code}" + (f": {detail}" if detail else ""))
        self.code = code


def redact(text):
    return " ".join(re.sub(r"https?://\S+", "[URL]", str(text)).split())


def fmt_bytes(value):
    value = float(value)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if value < 1024 or unit == "TB":
            return f"{value:.0f} {unit}" if unit == "B" else f"{value:.1f} {unit}"
        value /= 1024


def fmt_duration(seconds):
    seconds = int(max(0, seconds))
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m {seconds % 60}s"
    return f"{seconds // 3600}h {(seconds % 3600) // 60}m"


def http(url, method="GET", headers=None, data=None, timeout=60, allow=()):
    merged = {"User-Agent": USER_AGENT}
    merged.update(headers or {})
    request = urllib.request.Request(url, data=data, headers=merged, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        body = exc.read()[:600]
        if exc.code in allow:
            return exc.code, body
        raise HttpFail(exc.code, redact(body.decode("utf-8", "replace"))[:160]) from None
    except urllib.error.URLError as exc:
        raise HttpFail(0, exc.reason.__class__.__name__) from None
    except TimeoutError:
        raise HttpFail(0, "timeout") from None


class Reporter:
    def __init__(self, job_id):
        self.base = os.environ.get("DASHBOARD_API_URL", "").rstrip("/")
        self.token = os.environ.get("DASHBOARD_API_TOKEN", "")
        if not self.base or not self.token:
            raise RuntimeError("DASHBOARD_API_URL and DASHBOARD_API_TOKEN are required")
        print(f"::add-mask::{self.token}")
        self.job_id = job_id
        self.counters = {"done_files": 0, "done_bytes": 0, "failed_files": 0, "skipped_files": 0}
        self.last_progress = 0.0

    def post(self, path, payload):
        try:
            _, raw = http(self.base + path, "POST",
                          {"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
                          json.dumps(payload).encode(), timeout=25)
            return json.loads(raw) if raw else {}
        except (HttpFail, ValueError) as exc:
            print(f"WARNING: dashboard update failed ({exc})")
            return {}

    def start(self, accounts):
        run_id = os.environ.get("GITHUB_RUN_ID", "")
        server = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
        repo = os.environ.get("GITHUB_REPOSITORY", "")
        self.post("/api/gh/internal/transfer/start", {
            "job_id": self.job_id, "accounts": accounts,
            "run_id": int(run_id) if run_id.isdigit() else None,
            "run_url": f"{server}/{repo}/actions/runs/{run_id}" if run_id else "",
        })

    def register_existing(self, assets):
        assets = list(assets)
        for offset in range(0, len(assets), 50):
            result = self.post("/api/gh/internal/transfer/event", {
                "job_id": self.job_id,
                "assets": assets[offset:offset + 50],
            })
            if result.get("ok") is not True:
                raise RuntimeError("Could not register existing GitHub videos with the dashboard")

    def event(self, message=None, level="info", check_cancel=True, **fields):
        payload = {"job_id": self.job_id, "level": level, **self.counters, **fields}
        if message:
            payload["message"] = redact(message)[:300]
            print(f"{level.upper()}: {payload['message']}")
        result = self.post("/api/gh/internal/transfer/event", payload)
        if check_cancel and result.get("status") == "cancelled":
            raise Cancelled()

    def progress(self, phase, pct, name, size):
        now = time.monotonic()
        if now - self.last_progress < 3 and pct < 100:
            return
        self.last_progress = now
        self.event(None, current_phase=phase, current_pct=pct, current_file=name, current_size=size)

    def final(self, status, message, level="info", **fields):
        self.event(message, level, check_cancel=False, status=status, current_file="",
                   current_phase="", current_pct=0, **fields)


class DriveAccount:
    def __init__(self, name, client_id, secret, refresh):
        self.name, self.client_id, self.secret, self.refresh = name, client_id, secret, refresh
        self._token, self._at = None, 0.0

    def token(self):
        if self._token and time.monotonic() - self._at < 40 * 60:
            return self._token
        payload = urllib.parse.urlencode({
            "client_id": self.client_id, "client_secret": self.secret,
            "refresh_token": self.refresh, "grant_type": "refresh_token",
        }).encode()
        _, raw = http(GOOGLE_TOKEN, "POST", {"Content-Type": "application/x-www-form-urlencoded"}, payload)
        token = json.loads(raw).get("access_token")
        if not token:
            raise RuntimeError(f"Google did not return an access token for {self.name}")
        self._token, self._at = token, time.monotonic()
        return token


def load_drive_accounts():
    accounts = []
    for name, prefix in (("drive1", "DRIVE"), ("drive2", "DRIVE2")):
        values = [os.environ.get(f"{prefix}_{part}", "") for part in ("CLIENT_ID", "CLIENT_SECRET", "REFRESH_TOKEN")]
        if all(values):
            accounts.append(DriveAccount(name, *values))
    if not accounts:
        raise RuntimeError("No Google Drive credentials are configured (DRIVE_CLIENT_ID / _SECRET / _REFRESH_TOKEN)")
    return accounts


def drive_meta(account, file_id):
    query = urllib.parse.urlencode({"fields": "id,name,size,trashed", "supportsAllDrives": "true"})
    try:
        _, raw = http(f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?{query}",
                      headers={"Authorization": f"Bearer {account.token()}"})
    except HttpFail as exc:
        if exc.code == 404:
            return None
        raise
    meta = json.loads(raw)
    return None if meta.get("trashed") else meta


def drive_list_files(account, query):
    files, page_token = [], None
    while True:
        params = {
            "q": query,
            "spaces": "drive",
            "pageSize": "1000",
            "fields": "nextPageToken,files(id,name,mimeType,size,createdTime)",
            "supportsAllDrives": "true",
            "includeItemsFromAllDrives": "true",
        }
        if page_token:
            params["pageToken"] = page_token
        url = f"{DRIVE_API}/files?{urllib.parse.urlencode(params)}"
        _, raw = http(url, headers={"Authorization": f"Bearer {account.token()}"})
        result = json.loads(raw)
        files.extend(result.get("files", []))
        page_token = result.get("nextPageToken")
        if not page_token:
            return files


def list_live_drive_recordings(accounts, selected=None, reporter=None):
    recordings = {}
    for account in accounts:
        roots = drive_list_files(
            account,
            f"name = 'LIVEVAULT' and mimeType = '{DRIVE_FOLDER_MIME}' "
            "and trashed = false and 'root' in parents",
        )
        pending = [
            item["id"] for item in roots
            if item.get("mimeType") == DRIVE_FOLDER_MIME
            and isinstance(item.get("id"), str)
            and re.fullmatch(r"[A-Za-z0-9_-]{10,200}", item["id"])
        ]
        seen_folders, account_recordings = set(), 0
        while pending:
            folder_id = pending.pop()
            if folder_id in seen_folders:
                continue
            seen_folders.add(folder_id)
            for item in drive_list_files(account, f"'{folder_id}' in parents and trashed = false"):
                file_id, name = item.get("id"), item.get("name")
                if not isinstance(file_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{10,200}", file_id):
                    continue
                if item.get("mimeType") == DRIVE_FOLDER_MIME:
                    pending.append(file_id)
                    continue
                if not isinstance(name, str):
                    continue
                match = DRIVE_RECORDING_PATTERN.fullmatch(name)
                if not match:
                    continue
                details = match.groupdict()
                try:
                    dt.datetime.strptime(details["started_at"], "%Y%m%d_%H%M%S")
                except ValueError:
                    continue
                username = details["username"]
                if selected is not None and username not in selected:
                    continue
                recordings.setdefault(file_id, {
                    "drive_id": file_id,
                    "username": username,
                    "room_id": details["room_id"],
                    "started_at": details["started_at"],
                    "part_number": int(details["part_number"]),
                    "filename": name,
                    "file_size": int(item.get("size") or 0),
                    "created_at": item.get("createdTime", ""),
                    "drive_account": account.name,
                })
                account_recordings += 1
        if reporter:
            reporter.event(
                f"Scanned Drive account {account.name}: {account_recordings} live recording(s) "
                f"in {len(seen_folders)} LIVEVAULT folder(s)"
            )
    return list(recordings.values())


def drive_download(account, file_id, dest, callback):
    url = f"{DRIVE_API}/files/{urllib.parse.quote(file_id, safe='')}?alt=media&supportsAllDrives=true"
    request = urllib.request.Request(url, headers={"Authorization": f"Bearer {account.token()}", "User-Agent": USER_AGENT})
    got = 0
    try:
        with urllib.request.urlopen(request, timeout=120) as response, dest.open("wb") as out:
            while True:
                chunk = response.read(CHUNK)
                if not chunk:
                    break
                out.write(chunk)
                got += len(chunk)
                callback(got)
    except urllib.error.HTTPError as exc:
        raise HttpFail(exc.code, "Drive download") from None
    except urllib.error.URLError as exc:
        raise HttpFail(0, exc.reason.__class__.__name__) from None
    return got


class ProgressFile:
    def __init__(self, path, callback):
        self.handle = path.open("rb")
        self.size = path.stat().st_size
        self.sent = 0
        self.callback = callback

    def read(self, amount=-1):
        data = self.handle.read(amount)
        self.sent += len(data)
        self.callback(self.sent)
        return data

    def close(self):
        self.handle.close()


def gh_headers(token, extra=None):
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28"}
    headers.update(extra or {})
    return headers


def list_assets(repo, token, release_id):
    assets, page = [], 1
    while True:
        _, raw = http(f"{API}/repos/{repo}/releases/{release_id}/assets?per_page=100&page={page}", headers=gh_headers(token))
        chunk = json.loads(raw)
        assets.extend(chunk)
        if len(chunk) < 100:
            return assets
        page += 1


def list_existing(repo, token):
    existing, releases, page = {}, {}, 1
    while True:
        _, raw = http(f"{API}/repos/{repo}/releases?per_page=100&page={page}", headers=gh_headers(token))
        batch = json.loads(raw)
        for release in batch:
            releases[release["tag_name"]] = release["id"]
            assets = release.get("assets") or []
            if len(assets) >= 30:
                assets = list_assets(repo, token, release["id"])
            for asset in assets:
                if asset.get("state") == "uploaded" and NAME_PATTERN.match(asset.get("name", "")):
                    existing[asset["name"]] = {
                        "asset_id": asset["id"],
                        "release_tag": release["tag_name"],
                        "release_url": release["html_url"],
                        "filename": asset["name"],
                        "download_url": asset.get("browser_download_url", ""),
                        "file_size": asset["size"],
                        "created_at": asset.get("created_at", ""),
                    }
        if len(batch) < 100:
            return existing, releases
        page += 1


def release_tag(username, started_at):
    day = int(started_at[6:8])
    return f"recordings-{username}-{started_at[:4]}-{started_at[4:6]}-d{(day - 1) // 10 + 1}"


def ensure_release(rep, repo, token, tag, releases):
    if tag in releases:
        return releases[tag]
    body = {"tag_name": tag, "name": tag, "body": "LIVEVAULT archived recordings",
            "draft": False, "prerelease": False, "make_latest": "false"}
    status, raw = http(f"{API}/repos/{repo}/releases", "POST", gh_headers(token, {"Content-Type": "application/json"}),
                       json.dumps(body).encode(), allow=(422,))
    if status == 422:
        _, raw = http(f"{API}/repos/{repo}/releases/tags/{urllib.parse.quote(tag)}", headers=gh_headers(token))
    release = json.loads(raw)
    releases[tag] = release["id"]
    rep.event(f"Folder created: GitHub release {tag}", "ok")
    return release["id"]


def upload_asset(repo, token, release_id, name, path, callback):
    url = f"{UPLOADS}/repos/{repo}/releases/{release_id}/assets?name={urllib.parse.quote(name)}"
    body = ProgressFile(path, callback)
    try:
        status, raw = http(url, "POST", gh_headers(token, {"Content-Type": "video/mp4", "Content-Length": str(body.size)}),
                           body, timeout=900, allow=(422,))
    finally:
        body.close()
    if status == 422:
        if b"already_exists" in raw:
            return None
        raise HttpFail(422, redact(raw.decode("utf-8", "replace"))[:120])
    return json.loads(raw)


def delete_asset(repo, token, asset_id):
    http(f"{API}/repos/{repo}/releases/assets/{asset_id}", "DELETE", gh_headers(token), allow=(404,))


def transfer_one(rep, accounts, item, releases, repo, token, directory):
    name, size = item["filename"], int(item.get("file_size") or 0)
    meta, source = None, None
    for account in accounts:
        meta = drive_meta(account, item["drive_id"])
        if meta:
            source = account
            break
    if not meta:
        return "missing", None
    drive_size = int(meta.get("size") or size)
    tag = release_tag(item["username"], item["started_at"])
    release_id = ensure_release(rep, repo, token, tag, releases)
    path = directory / name
    try:
        rep.progress("Downloading", 0, name, drive_size)
        got = drive_download(source, item["drive_id"], path, lambda n: rep.progress("Downloading", n / max(drive_size, 1) * 50, name, drive_size))
        if drive_size and got != drive_size:
            raise RuntimeError(f"download was {got} bytes, expected {drive_size}")
        asset = upload_asset(repo, token, release_id, name, path,
                             lambda n: rep.progress("Uploading", 50 + n / max(got, 1) * 50, name, drive_size))
        if asset is None:
            found = next((a for a in list_assets(repo, token, release_id) if a["name"] == name), None)
            if found and found["size"] == got:
                return "exists", None
            if found:
                delete_asset(repo, token, found["id"])
            raise RuntimeError("replaced an incomplete asset; retrying")
        if asset.get("size") != got or asset.get("state") != "uploaded":
            delete_asset(repo, token, asset["id"])
            raise RuntimeError("GitHub asset failed size verification")
        return "ok", {
            "asset_id": asset["id"], "release_tag": tag,
            "release_url": f"https://github.com/{repo}/releases/tag/{tag}",
            "filename": name, "download_url": asset.get("browser_download_url", ""),
            "file_size": got, "created_at": asset.get("created_at", ""),
        }
    finally:
        path.unlink(missing_ok=True)


def list_registered_held(rep):
    held, after = [], None
    while True:
        query = "?" + urllib.parse.urlencode({"after": after}) if after else ""
        _, raw = http(
            rep.base + "/api/gh/internal/held" + query,
            headers={"Authorization": f"Bearer {rep.token}"},
            timeout=30,
        )
        rows = json.loads(raw).get("held", [])
        held.extend(rows)
        if len(rows) < 200:
            return held
        after = rows[-1]["id"]


def collect(recordings, selected, existing, held=()):
    todo = []
    per_user = {}
    existing_for_dashboard = {}
    held_by_identity = {
        (
            item["username"],
            item["room_id"],
            item["started_at"],
            item["part_number"],
            item["filename"],
            int(item["file_size"]),
        )
        for item in held
    }
    for row in recordings:
        username = row["username"]
        if selected is not None and username not in selected:
            continue
        stats = per_user.setdefault(username, {"todo": 0, "have": 0})
        held_identity = (
            username,
            row["room_id"],
            row["started_at"],
            row["part_number"],
            row["filename"],
            int(row.get("file_size") or 0),
        )
        if row["filename"] in existing or held_identity in held_by_identity:
            stats["have"] += 1
            asset = existing.get(row["filename"])
            if asset:
                existing_for_dashboard[asset["asset_id"]] = asset
        else:
            stats["todo"] += 1
            todo.append(row)
    return todo, per_user, list(existing_for_dashboard.values())


def run(rep, selected, accounts_arg):
    repo = os.environ.get("LIBRARY_REPOSITORY") or os.environ["GITHUB_REPOSITORY"]
    token = os.environ.get("LIBRARY_GITHUB_TOKEN", "")
    if not token:
        raise RuntimeError("No GitHub token is available for uploads")
    accounts = load_drive_accounts()
    rep.start(accounts_arg)
    rep.event(f"Connected: {len(accounts)} Drive account(s), library repo {repo}", status="scanning")
    existing, releases = list_existing(repo, token)
    rep.event(f"GitHub release inventory: {len(existing)} video(s) in {len(releases)} folder(s)")
    held = list_registered_held(rep)
    if held:
        rep.event(f"GitHub held-video archive: {len(held)} registered video(s)")
    live_recordings = list_live_drive_recordings(accounts, selected, rep)
    todo, per_user, existing_for_dashboard = collect(live_recordings, selected, existing, held)
    rep.register_existing(existing_for_dashboard)
    for username in sorted(per_user):
        stats = per_user[username]
        rep.event(f"{username}: {stats['todo']} to copy, {stats['have']} already in GitHub")
    todo.sort(key=lambda r: (r["username"], r["started_at"], r["filename"]))
    total_files = len(todo)
    total_bytes = sum(int(r.get("file_size") or 0) for r in todo)
    if not todo:
        have = sum(stats["have"] for stats in per_user.values())
        rep.final("completed", f"Drive scan complete: {len(live_recordings)} live recording(s), "
                  f"{have} already in GitHub, nothing to copy", "ok",
                  total_files=0, total_bytes=0)
        return 0
    rep.event(
        f"Drive scan complete: {len(live_recordings)} live recording(s), "
        f"{sum(stats['have'] for stats in per_user.values())} already in GitHub, "
        f"{total_files} to copy"
    )
    eta = total_bytes / DEFAULT_RATE + 4 * total_files
    rep.event(f"Counted {total_files} file(s), {fmt_bytes(total_bytes)}. Rough estimate: {fmt_duration(eta)}",
              status="running", total_files=total_files, total_bytes=total_bytes)
    started, failures_in_row, missing_total = time.monotonic(), 0, 0
    with tempfile.TemporaryDirectory(prefix="livevault-transfer-") as temp:
        directory = Path(temp)
        for index, item in enumerate(todo, 1):
            if time.monotonic() - started > TIME_BUDGET_SECONDS:
                remaining = total_files - index + 1
                rep.event(f"Time limit reached with {remaining} file(s) left. Start the copy again to continue.", "warn")
                break
            name, size = item["filename"], int(item.get("file_size") or 0)
            if size > MAX_ASSET_BYTES:
                rep.counters["skipped_files"] += 1
                rep.event(f"Skipped {name}: larger than GitHub's 2 GB asset limit", "warn")
                continue
            if not NAME_PATTERN.match(name):
                rep.counters["skipped_files"] += 1
                rep.event(f"Skipped {name}: unexpected file name", "warn")
                continue
            rep.event(f"[{index}/{total_files}] {name} ({fmt_bytes(size)})")
            began, result, asset, error = time.monotonic(), None, None, ""
            for attempt in (1, 2, 3):
                try:
                    result, asset = transfer_one(rep, accounts, item, releases, repo, token, directory)
                    break
                except (HttpFail, OSError, RuntimeError, ValueError) as exc:
                    error = redact(exc)
                    if attempt < 3:
                        rep.event(f"Retry {attempt}/2 for {name}: {error}", "warn")
                        time.sleep(10 * attempt)
            if result == "missing":
                rep.counters["skipped_files"] += 1
                missing_total += 1
                rep.event(f"Not visible in any Drive account (HTTP 404): {name}", "warn", missing=[name])
                continue
            if result in ("ok", "exists"):
                failures_in_row = 0
                rep.counters["done_files"] += 1
                rep.counters["done_bytes"] += size
                speed = size / max(time.monotonic() - began, 0.1)
                label = "Already in GitHub" if result == "exists" else f"Copied and verified at {fmt_bytes(speed)}/s"
                extra = {"asset": asset} if asset else {}
                rep.event(f"{label}: {name}", "ok", current_file="", current_pct=0, **extra)
                continue
            failures_in_row += 1
            rep.counters["failed_files"] += 1
            rep.event(f"Failed after 3 attempts: {name}: {error}", "error")
            if failures_in_row >= 5:
                rep.final("failed", "Stopping: 5 files in a row failed. Check the GitHub token and Drive access.", "error")
                return 1
    elapsed = max(time.monotonic() - started, 1)
    done, failed = rep.counters["done_files"], rep.counters["failed_files"]
    rate = rep.counters["done_bytes"] / elapsed
    summary = (f"Finished in {fmt_duration(elapsed)}: {done} copied ({fmt_bytes(rep.counters['done_bytes'])}), "
               f"{failed} failed, {rep.counters['skipped_files']} skipped")
    if done == 0 and failed > 0:
        rep.final("failed", summary, "error", bytes_per_second=0)
        return 1
    rep.final("completed", summary, "warn" if failed else "ok", bytes_per_second=rate)
    return 0


def _stop(_signum, _frame):
    raise Cancelled()


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--fail":
        rep = Reporter(sys.argv[2])
        rep.final("failed", "The transfer worker stopped unexpectedly. Open the run on GitHub for details.", "error")
        return 0
    if len(sys.argv) < 2 or not re.fullmatch(r"[A-Za-z0-9-]{8,64}", sys.argv[1]):
        raise ValueError("Usage: drive_to_github.py JOB_ID [ACCOUNTS|all]")
    accounts_arg = sys.argv[2].strip() if len(sys.argv) > 2 else "all"
    selected = None
    if accounts_arg and accounts_arg.lower() != "all":
        selected = {a.strip().lstrip("@").lower() for a in accounts_arg.split(",") if a.strip()}
    rep = Reporter(sys.argv[1])
    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    try:
        return run(rep, selected, accounts_arg)
    except Cancelled:
        rep.final("cancelled", "Transfer stopped", "warn")
        return 0
    except Exception as exc:  # last resort so the dashboard always learns what happened
        rep.final("failed", f"Transfer failed: {redact(exc)}", "error")
        return 1


if __name__ == "__main__":
    sys.exit(main())
