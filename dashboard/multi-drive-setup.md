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

The day player fetches parts from both Drive and GitHub, groups them by LIVE session, and plays each unique part once in order. If a part exists in both locations, it prefers GitHub; if GitHub playback fails, it tries the matching Drive copy. The playlist labels each part's storage location and lets you jump to a specific part. The Drive library's shared filters and sort order also apply to the GitHub library. To choose Drive for one GitHub part, select **Move to Drive** in the GitHub video library; **Copy to Drive** keeps both copies.

The **Drive storage** panel can queue a copy or move of matching recordings found directly inside the `LIVEVAULT` folders on all configured Drive accounts. The migration scans Google Drive rather than relying on the dashboard's recording list, so stale or missing dashboard rows do not block it. Files outside the `LIVEVAULT` folders, or files without the standard LIVEVAULT recording filename, are not included. Copy leaves every original in Drive. Move removes an original only after a same-session GitHub copy is verified and registered; failed or oversized files stay in Drive. Matching GitHub copies are checked before uploading again. The job runs sequentially in GitHub Actions, and its logs show per-file results.

For a gradual migration, use the bounded workflow batches instead of starting one long all-recordings job:

1. In GitHub, open **Actions → Manage Drive recordings → Run workflow** and choose `drive-to-github-batch`.
2. Leave **Transfer mode** as `copy` to preserve every Drive original. Choose the Drive account and keep the default batch size of 10 (the supported range is 1–100).
3. Run one account at a time: select `drive1` first, then `drive2` and any other configured accounts. Leave **Resume after Drive ID** blank for the first batch of each account.
4. After each run, find `NEXT_DRIVE_ID` in the logs and paste it into the next run for that same account. If a file returns 404 under its assigned account, the batch checks all configured accounts. If none can see it, the stale catalog entry is skipped and reported. If another account can see it, the batch stops so its account assignment can be corrected. Other failures stop at that file without advancing the cursor. Oversized files are skipped and left in Drive. Continue until each account reports `has_more=false`.
5. Review the GitHub library and playback while the Drive copies still exist. Only then use the workflow's `move` mode or the dashboard's bulk move if you want to delete verified Drive originals. Files larger than GitHub's 2 GiB per-file limit cannot migrate and stay in Drive.

To check a specific file against Google Drive itself, run **Actions → Manage Drive recordings → Run workflow → `drive-verify`** and enter its Drive file ID. This performs read-only Google Drive API lookups for every configured account and does not use or change the dashboard catalog. A 404 means the file is not visible to that account; if every account returns 404, Google does not distinguish a deleted file from one the accounts cannot access.

Each video must be smaller than 2 GiB to upload as a GitHub release asset; larger files remain in Drive and are reported in the workflow logs. That limit is per file, not a 2 GiB total-library allowance. GitHub does not report a total quota or remaining release-storage capacity, so use copy mode first and monitor the tracked library total. The batch cursor is a Drive ID checkpoint, not a date; it makes reruns resumable and prevents restarting the scan from the beginning.
