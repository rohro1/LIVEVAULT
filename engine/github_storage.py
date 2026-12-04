import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from urllib.parse import urlparse


API = "https://api.github.com"
RELEASE_TAG = "livevault-held"
RELEASE_NAME = "LIVEVAULT held recordings"
MAX_ASSET_BYTES = 2 * 1024**3 - 1
ALLOWED_DOWNLOAD_HOSTS = {
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
}


class GitHubStorageError(RuntimeError):
    pass


def github_credentials():
    token = os.environ.get("GITHUB_TOKEN", "")
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    if not token or not repository:
        raise GitHubStorageError(
            "GitHub Actions token and repository are required for video storage"
        )
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository):
        raise GitHubStorageError("GitHub repository configuration is invalid")
    return token, repository


def _api_request(token, repository, path, method="GET", body=None):
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "LIVEVAULT/1.0",
    }
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(
        f"{API}/repos/{repository}{path}",
        data=data,
        method=method,
        headers=headers,
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            raw = response.read()
            return response.status, json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return 404, {}
        raise GitHubStorageError(
            f"GitHub storage request failed (HTTP {error.code})"
        ) from None
    except urllib.error.URLError as error:
        raise GitHubStorageError(
            f"GitHub storage request failed ({error.reason.__class__.__name__})"
        ) from None


def _release(token, repository, create):
    repository_status, repository_info = _api_request(token, repository, "")
    if repository_status != 200 or not isinstance(repository_info, dict):
        raise GitHubStorageError(
            "GitHub repository could not be verified for LIVEVAULT video storage"
        )
    path = f"/releases/tags/{RELEASE_TAG}"
    status, release = _api_request(token, repository, path)
    if status == 404:
        if not create:
            return None
        _, release = _api_request(
            token,
            repository,
            "/releases",
            method="POST",
            body={
                "tag_name": RELEASE_TAG,
                "name": RELEASE_NAME,
                "body": (
                    "Unpublished LIVEVAULT video storage. Managed by the dashboard; "
                    "visible only to users with push access; do not publish."
                ),
                "draft": True,
            },
        )
    if (
        not isinstance(release, dict)
        or not isinstance(release.get("id"), int)
        or release.get("draft") is not True
        or release.get("tag_name") != RELEASE_TAG
    ):
        raise GitHubStorageError(
            "The LIVEVAULT storage release is not an unpublished draft; refusing to store videos"
        )
    return release


def _release_assets(token, repository, release_id):
    assets = []
    page = 1
    while True:
        _, page_assets = _api_request(
            token,
            repository,
            f"/releases/{release_id}/assets?per_page=100&page={page}",
        )
        if not isinstance(page_assets, list):
            raise GitHubStorageError("GitHub returned an invalid release asset list")
        assets.extend(page_assets)
        if len(page_assets) < 100:
            return assets
        page += 1


def upload_release_asset(path, name):
    path = Path(path)
    size = path.stat().st_size
    if not 0 < size <= MAX_ASSET_BYTES:
        raise GitHubStorageError(
            "GitHub release assets must be non-empty and smaller than 2 GiB"
        )
    token, repository = github_credentials()
    release = _release(token, repository, create=True)
    assets = _release_assets(token, repository, release["id"])
    existing = next((asset for asset in assets if asset.get("name") == name), None)
    if existing is not None:
        if existing.get("size") == size:
            return existing
        delete_release_asset(existing["id"])

    upload_url = release.get("upload_url", "").split("{", 1)[0]
    parsed_upload_url = urlparse(upload_url)
    if (
        parsed_upload_url.scheme != "https"
        or parsed_upload_url.hostname != "uploads.github.com"
    ):
        raise GitHubStorageError("GitHub returned an invalid release upload URL")
    upload_path = (
        parsed_upload_url.path
        + "?"
        + urllib.parse.urlencode({"name": name})
    )
    connection = http.client.HTTPSConnection(
        parsed_upload_url.hostname,
        parsed_upload_url.port or 443,
        timeout=1800,
    )
    try:
        connection.putrequest("POST", upload_path)
        connection.putheader("Authorization", f"Bearer {token}")
        connection.putheader("Accept", "application/vnd.github+json")
        connection.putheader("X-GitHub-Api-Version", "2022-11-28")
        connection.putheader("User-Agent", "LIVEVAULT/1.0")
        connection.putheader("Content-Type", "video/mp4")
        connection.putheader("Content-Length", str(size))
        connection.endheaders()
        with path.open("rb") as source:
            while chunk := source.read(1024 * 1024):
                connection.send(chunk)
        response = connection.getresponse()
        raw = response.read()
        if not 200 <= response.status < 300:
            raise GitHubStorageError(
                f"GitHub release upload failed (HTTP {response.status})"
            )
    except (http.client.HTTPException, OSError) as error:
        raise GitHubStorageError(
            f"GitHub release upload failed ({error.__class__.__name__})"
        ) from None
    finally:
        connection.close()
    try:
        asset = json.loads(raw)
    except (TypeError, ValueError):
        raise GitHubStorageError("GitHub returned invalid release asset metadata") from None
    if (
        not isinstance(asset, dict)
        or not isinstance(asset.get("id"), int)
        or asset.get("name") != name
        or asset.get("size") != size
    ):
        raise GitHubStorageError("GitHub release asset did not pass verification")
    return asset


def delete_release_asset(asset_id):
    if not isinstance(asset_id, int) or asset_id < 1:
        raise GitHubStorageError("GitHub release asset ID is invalid")
    token, repository = github_credentials()
    status, _ = _api_request(
        token, repository, f"/releases/assets/{asset_id}", method="DELETE"
    )
    if status not in {200, 204, 404}:
        raise GitHubStorageError(
            f"GitHub release asset deletion failed (HTTP {status})"
        )


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, new_url):
        return None


def download_release_asset(asset_id, destination):
    if not isinstance(asset_id, int) or asset_id < 1:
        raise GitHubStorageError("GitHub release asset ID is invalid")
    token, repository = github_credentials()
    request = urllib.request.Request(
        f"{API}/repos/{repository}/releases/assets/{asset_id}",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/octet-stream",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "LIVEVAULT/1.0",
        },
    )
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=300) as response:
            _copy_asset(response, destination)
            return
    except urllib.error.HTTPError as error:
        if error.code not in {301, 302, 303, 307, 308}:
            raise GitHubStorageError(
                f"GitHub held video download failed (HTTP {error.code})"
            ) from None
        location = error.headers.get("Location")
    except urllib.error.URLError as error:
        raise GitHubStorageError(
            f"GitHub held video download failed ({error.reason.__class__.__name__})"
        ) from None
    parsed = urlparse(location or "")
    if parsed.scheme != "https" or parsed.hostname not in ALLOWED_DOWNLOAD_HOSTS:
        raise GitHubStorageError("GitHub returned an untrusted video download location")
    try:
        with urllib.request.urlopen(
            urllib.request.Request(location, headers={"User-Agent": "LIVEVAULT/1.0"}),
            timeout=300,
        ) as response:
            _copy_asset(response, destination)
    except urllib.error.HTTPError as error:
        raise GitHubStorageError(
            f"GitHub held video download failed (HTTP {error.code})"
        ) from None
    except urllib.error.URLError as error:
        raise GitHubStorageError(
            f"GitHub held video download failed ({error.reason.__class__.__name__})"
        ) from None


def _copy_asset(response, destination):
    with open(destination, "wb") as target:
        while chunk := response.read(1024 * 1024):
            target.write(chunk)
