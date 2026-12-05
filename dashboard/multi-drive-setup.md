# Multi-Drive setup

## 1. Add the recording account column

For an existing LIVEVAULT D1 database, open **Cloudflare Dashboard → Workers & Pages → D1 → your LIVEVAULT database → Console** and run the SQL in [`add-drive-account.sql`](./add-drive-account.sql) once, before deploying this version. Do not run that migration on a new database created from the updated [`schema.sql`](./schema.sql).

## 2. Add up to five Google Drive accounts

In GitHub, open **Settings → Secrets and variables → Actions → New repository secret**. Add a secret named `DRIVE_ACCOUNTS`. Its value must be a JSON array, with `drive1` first and only the accounts you have configured (one to five). Use [`../drive_accounts.example.json`](../drive_accounts.example.json) as a shape, remove unused entries, and replace every remaining placeholder with the matching refresh token. Keep the existing `DRIVE_CLIENT_ID` and `DRIVE_CLIENT_SECRET` secrets; they are used for each account unless optional per-account OAuth client values are provided.

The `drive1` refresh token should be the value currently stored in `DRIVE_REFRESH_TOKEN`. Each additional token must belong to the Google account that owns that Drive and be authorized through the same LIVEVAULT Google OAuth setup. Never paste tokens into chat, commit them, or put them in a public repository file. If you save a local working copy named `drive_accounts.json`, Git ignores it; the workflow reads the GitHub secret, not that local file.

When you manually copy or move videos to Drive, the Drive-admin workflow tries configured accounts in order. It keeps a 2 GiB free-space reserve by default and moves to the next account when the current account has insufficient space or Google reports a storage-quota error. Set the repository variable `DRIVE_MIN_FREE_BYTES` to change the reserve; `0` disables the reserve. Unlimited-storage accounts remain eligible.

## 3. Check status

The dashboard's **Drive storage** panel shows the latest successful usage for each configured account and any account-specific refresh error. Use **Refresh storage** to queue an update. Existing Drive recordings retain their Drive account assignment; new recordings appear in the GitHub video library. Bulk account pause/resume is available beside **Check all now**.

The code change does not add or authorize household Google accounts by itself: configure `DRIVE_ACCOUNTS` with valid tokens before expecting those destinations to accept uploads.

## 4. Use GitHub as primary video storage

New recording parts upload only to the repository's unpublished `LIVEVAULT held recordings` draft release. If GitHub upload or registration fails, the part is reported as a failure and is not sent to Drive. The recorder can retry it while the workflow job is running, but runner files are temporary and are not preserved after the job ends. The main repository can remain public: GitHub only lists draft releases to users with push access, so the video assets are not listed to the public. **Never publish this draft release**; publishing it makes its assets public. The `record` and `drive-admin` workflows need `contents: write`; this version configures those permissions.

The dashboard's **GitHub video library** lists registered GitHub parts. The dashboard `GITHUB_PAT` must belong to a user with access to the repository and `Contents: Read` permission; the dashboard checks access to a held video asset as well as repository access. If playback fails with HTTP 403, update the `GITHUB_PAT` secret in Cloudflare Pages after granting the permission.

The storage panel labels the sum of registered video parts as **Library total (tracked use, not a quota)**. GitHub's 2 GiB release-asset limit applies to each individual file, not to the total library. The bar compares the largest file with the maximum upload size per file. GitHub's API does not provide a total release-storage quota or remaining-space figure.

The day player fetches parts from both Drive and GitHub, groups them by LIVE session, and plays each unique part once in order. If a part exists in both locations, it prefers GitHub; if GitHub playback fails, it tries the matching Drive copy. The playlist labels each part's storage location and lets you jump to a specific part. To choose Drive for one GitHub part, select **Move to Drive** in the GitHub video library; **Copy to Drive** keeps both copies. GitHub release assets have a per-file size limit below 2 GiB; oversized parts fail and are not automatically sent to Drive.
