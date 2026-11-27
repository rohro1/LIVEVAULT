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
