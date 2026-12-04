# Multi-Drive setup

## 1. Add the recording account column

For an existing LIVEVAULT D1 database, open **Cloudflare Dashboard → Workers & Pages → D1 → your LIVEVAULT database → Console** and run the SQL in [`add-drive-account.sql`](./add-drive-account.sql) once, before deploying this version. Do not run that migration on a new database created from the updated [`schema.sql`](./schema.sql).

## 2. Add up to five Google Drive accounts

In GitHub, open **Settings → Secrets and variables → Actions → New repository secret**. Add a secret named `DRIVE_ACCOUNTS`. Its value must be a JSON array, with `drive1` first and only the accounts you have configured (one to five). Use [`../drive_accounts.example.json`](../drive_accounts.example.json) as a shape, remove unused entries, and replace every remaining placeholder with the matching refresh token. Keep the existing `DRIVE_CLIENT_ID` and `DRIVE_CLIENT_SECRET` secrets; they are used for each account unless optional per-account OAuth client values are provided.

The `drive1` refresh token should be the value currently stored in `DRIVE_REFRESH_TOKEN`. Each additional token must belong to the Google account that owns that Drive and be authorized through the same LIVEVAULT Google OAuth setup. Never paste tokens into chat, commit them, or put them in a public repository file. If you save a local working copy named `drive_accounts.json`, Git ignores it; the workflow reads the GitHub secret, not that local file.

The recorder tries accounts in the configured order. For multiple Drives, it keeps a 2 GiB free-space reserve by default and moves to the next account when the current account has insufficient space or Google reports a storage-quota error. Set the repository variable `DRIVE_MIN_FREE_BYTES` to change the reserve; `0` disables the reserve. Unlimited-storage accounts remain eligible.

## 3. Check status

The dashboard's **Drive storage** panel shows the latest successful usage for each configured account and any account-specific refresh error. Use **Refresh storage** to queue an update. Existing recordings are assigned to `drive1`; new recording rows show their destination Drive account. Bulk account pause/resume is available beside **Check all now**.

The code change does not add or authorize household Google accounts by itself: configure `DRIVE_ACCOUNTS` with valid tokens before expecting those destinations to accept uploads.

## 4. Use GitHub as a second video store

When every configured Drive reports that it is out of space, the recorder stores that finished video in the repository's unpublished `LIVEVAULT held recordings` draft release. The repository must remain private, and that release must not be published. The `record` and `drive-admin` workflows need `contents: write`; this version configures those workflow permissions.

The dashboard's **Held uploads (GitHub storage)** section lists videos in GitHub and reports the tracked total. GitHub does not expose a total release-storage quota or free-space value, so the bar shows the largest video against GitHub's per-file upload limit instead of inventing an available-space percentage. The dashboard `GITHUB_PAT` needs repository access to report status and `Contents: Read` to play GitHub-stored videos.

Use **Copy to Drive** or **Copy to GitHub** to keep both copies. Use the corresponding **Move** action to remove the source only after the destination upload is verified. Items that do not fit remain at the source. GitHub release assets have a per-file size limit below 2 GiB; larger video parts cannot be held there.
