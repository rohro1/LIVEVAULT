const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const OPEN = ["queued", "scanning", "running"];
const STALE_MS = 10 * 60_000;
const LIBRARY_STALE_MS = 10 * 60_000;
const NAME_PATTERN = /^(.+)_(\d+)_(\d{8}_\d{6})_part(\d{3,})\.mp4$/;
const SYNC_KEY = "github_library_sync";
const LIBRARY_ROWS = `(
  SELECT asset_id, username, room_id, started_at, part_number, filename, download_url,
         release_url, release_tag, file_size, duration_seconds, created_at,
         'release' AS source, 'drive' AS origin, NULL AS held_id
  FROM github_recordings g
  WHERE NOT EXISTS (
    SELECT 1 FROM github_recordings newer
    WHERE newer.username = g.username AND newer.room_id = g.room_id
      AND newer.started_at = g.started_at AND newer.part_number = g.part_number
      AND newer.asset_id > g.asset_id
  )
  UNION ALL
  SELECT CAST(h.object_key AS INTEGER) AS asset_id, h.username, h.room_id, h.started_at,
         h.part_number, h.filename, '' AS download_url, '' AS release_url,
         '' AS release_tag, h.file_size, h.duration_seconds, h.created_at,
         'held' AS source,
         CASE WHEN lower(COALESCE(h.reason, '')) = 'copied from google drive'
              THEN 'drive' ELSE 'github' END AS origin,
         h.id AS held_id
  FROM held_recordings h
  WHERE NOT EXISTS (
    SELECT 1 FROM github_recordings g
    WHERE g.username = h.username AND g.room_id = h.room_id
      AND g.started_at = h.started_at AND g.part_number = h.part_number
  )
  AND NOT EXISTS (
    SELECT 1 FROM held_recordings newer
    WHERE newer.username = h.username AND newer.room_id = h.room_id
      AND newer.started_at = h.started_at AND newer.part_number = h.part_number
      AND newer.id > h.id
  )
)`;

function base64UrlToBytes(value) {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
async function hmacKey(secret) {
  if (!secret) throw new HttpError(503, "Dashboard session secret is not configured");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function validSession(request, secret) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)lv_session=(\d+)\.([A-Za-z0-9_-]+)/);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  try {
    return await crypto.subtle.verify("HMAC", await hmacKey(secret), base64UrlToBytes(match[2]),
      new TextEncoder().encode(`lv1:${match[1]}`));
  } catch { return false; }
}
function constantTimeEqual(left, right) {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) mismatch |= (a[i] || 0) ^ (b[i] || 0);
  return mismatch === 0;
}
async function internalAuthorized(request, env) {
  if (!env.DASHBOARD_API_TOKEN) throw new HttpError(503, "Dashboard ingest is not configured");
  const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/, "");
  if (!constantTimeEqual(supplied, env.DASHBOARD_API_TOKEN)) {
    throw new HttpError(401, "Dashboard ingest authorization failed");
  }
}
async function readJson(request) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 65536) throw new HttpError(413, "Request body is too large");
  try { return JSON.parse(text); } catch { throw new HttpError(400, "Request body must be valid JSON"); }
}
function requireSameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin || origin !== new URL(request.url).origin) throw new HttpError(403, "Request origin was rejected");
}
function trackedUsername(value) {
  if (typeof value !== "string") throw new HttpError(400, "Username is required");
  const username = value.trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,24}$/.test(username)) throw new HttpError(400, "Enter a valid TikTok username");
  return username;
}
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function newYorkDateBoundary(value) {
  const target = Date.parse(`${value}T00:00:00.000Z`);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  let candidate = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(candidate)).map(({ type, value: part }) => [type, part]));
    const represented = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day),
      Number(parts.hour), Number(parts.minute), Number(parts.second));
    const correction = target - represented;
    candidate += correction;
    if (!correction) break;
  }
  return new Date(candidate).toISOString();
}

// Same filter / sort / paging rules as the Drive recordings list.
function libraryFilters(searchParams) {
  const clauses = [];
  const bindings = [];
  const origin = searchParams.get("origin") || "";
  if (origin && !["drive", "github"].includes(origin)) {
    throw new HttpError(400, "GitHub library source is invalid");
  }
  if (origin) { clauses.push("origin = ?"); bindings.push(origin); }
  const account = searchParams.get("account") || "";
  if (account) { clauses.push("username = ?"); bindings.push(trackedUsername(account)); }
  const startedFrom = searchParams.get("started_from") || "";
  const startedTo = searchParams.get("started_to") || "";
  const uploadedFrom = searchParams.get("uploaded_from") || "";
  const uploadedTo = searchParams.get("uploaded_to") || "";
  for (const [label, value] of [["Started", startedFrom], ["Started", startedTo],
    ["Uploaded", uploadedFrom], ["Uploaded", uploadedTo]]) {
    if (value && !validDate(value)) throw new HttpError(400, `${label} date filter is invalid`);
  }
  if (startedFrom && startedTo && startedFrom > startedTo) throw new HttpError(400, "Started date range is reversed");
  if (uploadedFrom && uploadedTo && uploadedFrom > uploadedTo) throw new HttpError(400, "Uploaded date range is reversed");
  if (startedFrom) { clauses.push("substr(started_at, 1, 8) >= ?"); bindings.push(startedFrom.replaceAll("-", "")); }
  if (startedTo) { clauses.push("substr(started_at, 1, 8) <= ?"); bindings.push(startedTo.replaceAll("-", "")); }
  if (uploadedFrom) { clauses.push("created_at >= ?"); bindings.push(newYorkDateBoundary(uploadedFrom)); }
  if (uploadedTo) {
    const following = new Date(Date.parse(`${uploadedTo}T00:00:00.000Z`) + 86400000).toISOString().slice(0, 10);
    clauses.push("created_at < ?"); bindings.push(newYorkDateBoundary(following));
  }
  const part = searchParams.get("part") || "";
  if (part) {
    if (!/^\d{1,6}$/.test(part) || Number(part) < 1) throw new HttpError(400, "Part filter must be a positive number");
    clauses.push("part_number = ?"); bindings.push(Number(part));
  }
  function metric(name, label, factor, maximum) {
    const raw = searchParams.get(name) || "";
    if (!raw) return null;
    if (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(raw)) throw new HttpError(400, `${label} filter must be a non-negative number`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value > maximum) throw new HttpError(400, `${label} filter is outside the supported range`);
    return value * factor;
  }
  const minSize = metric("size_min", "Minimum size", 1048576, 1_000_000);
  const maxSize = metric("size_max", "Maximum size", 1048576, 1_000_000);
  if (minSize !== null && maxSize !== null && minSize > maxSize) throw new HttpError(400, "File size range is reversed");
  if (minSize !== null) { clauses.push("file_size >= ?"); bindings.push(minSize); }
  if (maxSize !== null) { clauses.push("file_size <= ?"); bindings.push(maxSize); }
  const drive = (searchParams.get("drive") || "").trim();
  if (drive.length > 100) throw new HttpError(400, "File filter is too long");
  if (drive) {
    clauses.push("(instr(lower(filename), lower(?)) > 0 OR instr(lower(CAST(asset_id AS TEXT)), lower(?)) > 0)");
    bindings.push(drive, drive);
  }
  const minDuration = metric("duration_min", "Minimum duration", 60, 100_000);
  const maxDuration = metric("duration_max", "Maximum duration", 60, 100_000);
  if (minDuration !== null && maxDuration !== null && minDuration > maxDuration) throw new HttpError(400, "Duration range is reversed");
  if (minDuration !== null) { clauses.push("duration_seconds >= ?"); bindings.push(minDuration); }
  if (maxDuration !== null) { clauses.push("duration_seconds <= ?"); bindings.push(maxDuration); }
  const search = (searchParams.get("search") || "").trim();
  if (search.length > 100) throw new HttpError(400, "Search filter is too long");
  if (search) {
    const cols = ["username", "room_id", "started_at", "created_at", "part_number", "filename",
      "asset_id", "file_size", "duration_seconds", "release_tag"];
    clauses.push(`(${cols.map((c) => `instr(lower(CAST(COALESCE(${c}, '') AS TEXT)), lower(?)) > 0`).join(" OR ")})`);
    bindings.push(...cols.map(() => search));
  }
  const sort = searchParams.get("sort") || "uploaded_desc";
  const sorts = {
    started_desc: "started_at DESC, username ASC, part_number ASC, asset_id DESC",
    started_asc: "started_at ASC, username ASC, part_number ASC, asset_id ASC",
    uploaded_desc: "created_at DESC, asset_id DESC",
    uploaded_asc: "created_at ASC, asset_id ASC",
  };
  if (!Object.hasOwn(sorts, sort)) throw new HttpError(400, "Recording sort order is invalid");
  const rawPage = searchParams.get("page") || "1";
  if (!/^\d+$/.test(rawPage) || !Number.isSafeInteger(Number(rawPage)) || Number(rawPage) < 1 || Number(rawPage) > 1_000_000) {
    throw new HttpError(400, "Recording page number is invalid");
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    bindings, sortExpression: sorts[sort], requestedPage: Number(rawPage),
  };
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  const q = (sql) => env.DB.prepare(sql);
  await env.DB.batch([
    q(`CREATE TABLE IF NOT EXISTS dashboard_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`),
    q(`CREATE TABLE IF NOT EXISTS github_recordings (
      asset_id INTEGER PRIMARY KEY, release_tag TEXT NOT NULL, release_url TEXT NOT NULL,
      username TEXT NOT NULL, room_id TEXT NOT NULL, started_at TEXT NOT NULL,
      part_number INTEGER NOT NULL, filename TEXT NOT NULL, download_url TEXT NOT NULL,
      file_size INTEGER NOT NULL, duration_seconds REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, synced_at TEXT NOT NULL)`),
    q("CREATE INDEX IF NOT EXISTS github_recordings_created_at_idx ON github_recordings(created_at DESC)"),
    q("CREATE INDEX IF NOT EXISTS github_recordings_filename_idx ON github_recordings(filename)"),
    q(`CREATE TABLE IF NOT EXISTS held_recordings (
      id TEXT PRIMARY KEY, object_key TEXT NOT NULL, username TEXT NOT NULL,
      room_id TEXT NOT NULL, started_at TEXT NOT NULL, part_number INTEGER NOT NULL,
      filename TEXT NOT NULL, file_size INTEGER NOT NULL,
      duration_seconds REAL NOT NULL DEFAULT 0, reason TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')))`),
    q("CREATE INDEX IF NOT EXISTS held_recordings_created_at_idx ON held_recordings(created_at DESC)"),
    q("CREATE INDEX IF NOT EXISTS recordings_filename_idx ON recordings(filename)"),
    q(`CREATE TABLE IF NOT EXISTS transfer_jobs (
      job_id TEXT PRIMARY KEY, status TEXT NOT NULL, accounts TEXT NOT NULL DEFAULT '',
      total_files INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER NOT NULL DEFAULT 0,
      done_files INTEGER NOT NULL DEFAULT 0, done_bytes INTEGER NOT NULL DEFAULT 0,
      failed_files INTEGER NOT NULL DEFAULT 0, skipped_files INTEGER NOT NULL DEFAULT 0,
      current_file TEXT, current_phase TEXT, current_pct REAL NOT NULL DEFAULT 0,
      current_size INTEGER NOT NULL DEFAULT 0, run_id INTEGER, run_url TEXT,
      bytes_per_second REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
      started_at TEXT, updated_at TEXT NOT NULL, finished_at TEXT)`),
    q(`CREATE TABLE IF NOT EXISTS transfer_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, level TEXT NOT NULL,
      message TEXT NOT NULL, created_at TEXT NOT NULL)`),
    q("CREATE INDEX IF NOT EXISTS transfer_events_job_idx ON transfer_events(job_id, id)"),
    q(`CREATE TABLE IF NOT EXISTS transfer_missing (
      filename TEXT PRIMARY KEY, username TEXT NOT NULL, noted_at TEXT NOT NULL)`),
  ]);
  schemaReady = true;
}

async function githubRequest(env, repo, path, { method = "GET", body, allow = [] } = {}) {
  if (!env.GITHUB_PAT || !repo) throw new HttpError(503, "GitHub integration is not configured");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new HttpError(500, "GitHub repository configuration is invalid");
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_PAT}`, Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "LIVEVAULT-dashboard",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok && !allow.includes(response.status)) {
    const hint = response.status === 403 || response.status === 401
      ? " - the GitHub token lacks the needed permission (Actions: read/write, Contents: read)" : "";
    throw new HttpError(502, `GitHub request failed (HTTP ${response.status})${hint}`);
  }
  return response;
}

function libraryRepository(env) { return env.GITHUB_LIBRARY_REPOSITORY || env.GITHUB_REPOSITORY; }

async function readSyncState(env) {
  const row = await env.DB.prepare("SELECT value FROM dashboard_settings WHERE key = ?").bind(SYNC_KEY).first();
  if (!row) return null;
  try { return JSON.parse(row.value); } catch { return null; }
}

const UPSERT_SQL = `INSERT INTO github_recordings
  (asset_id, release_tag, release_url, username, room_id, started_at, part_number,
   filename, download_url, file_size, created_at, synced_at)
 SELECT json_extract(value, '$.asset_id'), json_extract(value, '$.release_tag'),
        json_extract(value, '$.release_url'), json_extract(value, '$.username'),
        json_extract(value, '$.room_id'), json_extract(value, '$.started_at'),
        json_extract(value, '$.part_number'), json_extract(value, '$.filename'),
        json_extract(value, '$.download_url'), json_extract(value, '$.file_size'),
        json_extract(value, '$.created_at'), ?
 FROM json_each(?) WHERE true
 ON CONFLICT(asset_id) DO UPDATE SET
   release_tag = excluded.release_tag, release_url = excluded.release_url,
   username = excluded.username, room_id = excluded.room_id, started_at = excluded.started_at,
   part_number = excluded.part_number, filename = excluded.filename,
   download_url = excluded.download_url, file_size = excluded.file_size,
   created_at = excluded.created_at, synced_at = excluded.synced_at`;

async function releaseAssets(env, repo, release) {
  const embedded = release.assets || [];
  if (embedded.length < 30) return embedded;

  const assets = [];
  for (let page = 1; ; page++) {
    const response = await githubRequest(
      env,
      repo,
      `/releases/${release.id}/assets?per_page=100&page=${page}`,
    );
    const batch = await response.json();
    if (!Array.isArray(batch)) throw new HttpError(502, "GitHub returned an invalid release asset list");
    assets.push(...batch);
    if (batch.length < 100) return assets;
  }
}

async function syncLibrary(env, force = false) {
  const repo = libraryRepository(env);
  const previous = await readSyncState(env);
  if (!force && previous?.at && Date.now() - Date.parse(previous.at) < 20_000) {
    return { ok: true, skipped: true, ...previous, synced_at: previous.at };
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || "")) throw new HttpError(500, "GitHub repository configuration is invalid");
  let releaseCount = 0;
  const assets = [];
  for (let page = 1; ; page++) {
    const response = await githubRequest(env, repo, `/releases?per_page=100&page=${page}`);
    const releases = await response.json();
    if (!Array.isArray(releases)) throw new HttpError(502, "GitHub returned an invalid release list");
    for (const release of releases) {
      releaseCount++;
      const releaseTag = release.tag_name || "";
      const releaseUrl = release.html_url || "";
      for (const asset of await releaseAssets(env, repo, release)) {
        const match = NAME_PATTERN.exec(asset?.name || "");
        if (!match || asset.state !== "uploaded") continue;
        assets.push({
          asset_id: Number(asset.id), release_tag: releaseTag, release_url: releaseUrl,
          username: match[1].toLowerCase(), room_id: match[2], started_at: match[3],
          part_number: Number(match[4]), filename: asset.name,
          download_url: asset.browser_download_url || "",
          file_size: Number(asset.size) || 0, created_at: asset.created_at || new Date().toISOString(),
        });
      }
    }
    if (releases.length < 100) break;
  }
  const syncedAt = new Date().toISOString();
  const statements = [];
  for (let i = 0; i < assets.length; i += 300) {
    statements.push(env.DB.prepare(UPSERT_SQL).bind(syncedAt, JSON.stringify(assets.slice(i, i + 300))));
  }
  statements.push(env.DB.prepare(
    `UPDATE github_recordings SET duration_seconds = (
       SELECT r.duration_seconds FROM recordings r
       WHERE r.filename = github_recordings.filename AND r.duration_seconds > 0 LIMIT 1)
     WHERE duration_seconds <= 0 AND EXISTS (
       SELECT 1 FROM recordings r WHERE r.filename = github_recordings.filename AND r.duration_seconds > 0)`));
  statements.push(env.DB.prepare("DELETE FROM github_recordings WHERE synced_at < ?").bind(syncedAt));
  statements.push(env.DB.prepare(
    `INSERT INTO dashboard_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).bind(SYNC_KEY, JSON.stringify({ at: syncedAt, truncated: false, assets: assets.length, releases: releaseCount, repository: repo })));
  for (let i = 0; i < statements.length; i += 50) await env.DB.batch(statements.slice(i, i + 50));
  return { ok: true, synced_at: syncedAt, truncated: false, assets: assets.length, releases: releaseCount };
}

async function listLibrary(request, env) {
  const filters = libraryFilters(new URL(request.url).searchParams);
  const [totalRow, usernamesResult, state, originsResult] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS count FROM ${LIBRARY_ROWS} AS library ${filters.where}`).bind(...filters.bindings).first(),
    env.DB.prepare(
      `SELECT username FROM (
         SELECT username FROM github_recordings
         UNION
         SELECT username FROM held_recordings
       ) ORDER BY username COLLATE NOCASE`,
    ).all(),
    readSyncState(env),
    env.DB.prepare(
      `SELECT origin, COUNT(*) AS count, COALESCE(SUM(file_size), 0) AS bytes
       FROM ${LIBRARY_ROWS} AS library GROUP BY origin`,
    ).all(),
  ]);
  const total = Number(totalRow?.count || 0);
  const pageSize = 15;
  const pages = Math.ceil(total / pageSize);
  const page = Math.min(filters.requestedPage, Math.max(1, pages));
  const rows = await env.DB.prepare(
    `SELECT asset_id, username, room_id, started_at, part_number, filename, download_url,
            release_url, release_tag, file_size, duration_seconds, created_at, source, origin, held_id
     FROM ${LIBRARY_ROWS} AS library ${filters.where}
     ORDER BY ${filters.sortExpression} LIMIT ? OFFSET ?`,
  ).bind(...filters.bindings, pageSize, (page - 1) * pageSize).all();
  const syncedAt = state?.at || null;
  const origins = { drive: { count: 0, bytes: 0 }, github: { count: 0, bytes: 0 } };
  for (const row of originsResult.results || []) {
    if (Object.hasOwn(origins, row.origin)) {
      origins[row.origin] = { count: Number(row.count), bytes: Number(row.bytes) };
    }
  }
  return json({
    recordings: rows.results || [], total, page, page_size: pageSize, pages,
    usernames: (usernamesResult.results || []).map((row) => row.username),
    origins,
    synced_at: syncedAt, stale: !syncedAt || Date.now() - Date.parse(syncedAt) > LIBRARY_STALE_MS,
    truncated: Boolean(state?.truncated),
  });
}

// ------------------------------------------------------------ transfer planning
async function buildPlan(env) {
  const [users, github, rate, state] = await Promise.all([
    env.DB.prepare(
      `SELECT r.username AS username, COUNT(*) AS drive_total,
              COALESCE(SUM(r.file_size), 0) AS drive_bytes,
              SUM(CASE WHEN g.filename IS NULL AND h.filename IS NULL AND m.filename IS NULL THEN 1 ELSE 0 END) AS pending,
              COALESCE(SUM(CASE WHEN g.filename IS NULL AND h.filename IS NULL AND m.filename IS NULL THEN r.file_size ELSE 0 END), 0) AS pending_bytes,
              SUM(CASE WHEN g.filename IS NULL AND h.filename IS NULL AND m.filename IS NOT NULL THEN 1 ELSE 0 END) AS unavailable
       FROM recordings r
       LEFT JOIN (SELECT DISTINCT filename FROM github_recordings) g ON g.filename = r.filename
       LEFT JOIN (
         SELECT DISTINCT username, room_id, started_at, part_number, filename, file_size
         FROM held_recordings
       ) h ON h.username = r.username AND h.room_id = r.room_id
         AND h.started_at = r.started_at AND h.part_number = r.part_number
         AND h.filename = r.filename AND h.file_size = r.file_size
       LEFT JOIN transfer_missing m ON m.filename = r.filename
       GROUP BY r.username ORDER BY r.username COLLATE NOCASE`).all(),
    env.DB.prepare(
      `SELECT COUNT(*) AS count FROM (
         SELECT username, room_id, started_at, part_number FROM github_recordings
         UNION
         SELECT username, room_id, started_at, part_number FROM held_recordings
       )`,
    ).first(),
    env.DB.prepare(
      `SELECT bytes_per_second FROM transfer_jobs WHERE status = 'completed' AND bytes_per_second > 0
       ORDER BY finished_at DESC LIMIT 1`).first(),
    readSyncState(env),
  ]);
  const list = (users.results || []).map((row) => ({
    username: row.username, drive_total: Number(row.drive_total), drive_bytes: Number(row.drive_bytes),
    pending: Number(row.pending), pending_bytes: Number(row.pending_bytes), unavailable: Number(row.unavailable),
  }));
  const sum = (key) => list.reduce((total, row) => total + row[key], 0);
  return {
    users: list,
    totals: {
      drive_total: sum("drive_total"), github_total: Number(github?.count || 0),
      pending: sum("pending"), pending_bytes: sum("pending_bytes"), unavailable: sum("unavailable"),
    },
    rate_bps: Number(rate?.bytes_per_second || 0),
    synced_at: state?.at || null,
    library_truncated: Boolean(state?.truncated),
  };
}

async function loadTransferPlan(env) {
  const state = await readSyncState(env);
  const syncedAt = Date.parse(state?.at || "");
  if (!Number.isFinite(syncedAt) || Date.now() - syncedAt > LIBRARY_STALE_MS) {
    await syncLibrary(env);
  }
  return buildPlan(env);
}

async function startTransfer(request, env) {
  requireSameOrigin(request);
  const body = await readJson(request);
  const requested = Array.isArray(body.accounts)
    ? [...new Set(body.accounts.map((account) => account === "all" ? "all" : trackedUsername(account)))]
    : [];
  if (!requested.length || requested.length > 300) throw new HttpError(400, "Choose at least one account");
  if (requested.includes("all") && requested.length !== 1) {
    throw new HttpError(400, "Choose all Drive folders or individual accounts, not both");
  }
  if (!env.GITHUB_PAT || !env.GITHUB_REPOSITORY) throw new HttpError(503, "GitHub integration is not configured");
  const active = await env.DB.prepare(
    `SELECT job_id FROM transfer_jobs WHERE status IN ('queued','scanning','running') AND updated_at > ? LIMIT 1`,
  ).bind(new Date(Date.now() - STALE_MS).toISOString()).first();
  if (active) throw new HttpError(409, "A transfer is already running. Wait for it to finish or stop it first.");
  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO transfer_jobs (job_id, status, accounts, total_files, total_bytes, created_at, updated_at)
       VALUES (?, 'queued', ?, 0, 0, ?, ?)`).bind(jobId, requested.join(","), now, now),
    env.DB.prepare("INSERT INTO transfer_events (job_id, level, message, created_at) VALUES (?, 'info', ?, ?)")
      .bind(jobId, `Transfer queued for ${requested.length} account(s): ${requested.join(", ").slice(0, 200)}`, now),
  ]);
  try {
    await githubRequest(env, env.GITHUB_REPOSITORY, "/actions/workflows/drive-transfer.yml/dispatches", {
      method: "POST", body: { ref: "main", inputs: { job_id: jobId, accounts: requested.join(",").slice(0, 60000) } },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "dispatch failed";
    await env.DB.batch([
      env.DB.prepare("UPDATE transfer_jobs SET status = 'failed', finished_at = ?, updated_at = ? WHERE job_id = ?").bind(now, now, jobId),
      env.DB.prepare("INSERT INTO transfer_events (job_id, level, message, created_at) VALUES (?, 'error', ?, ?)")
        .bind(jobId, `Could not start the transfer workflow: ${message}. Make sure drive-transfer.yml is on the main branch.`, now),
    ]);
    throw error;
  }
  return json({ ok: true, job_id: jobId }, 202);
}

async function cancelTransfer(request, env) {
  requireSameOrigin(request);
  const job = await env.DB.prepare(
    "SELECT job_id, run_id FROM transfer_jobs WHERE status IN ('queued','scanning','running') ORDER BY created_at DESC LIMIT 1").first();
  if (!job) throw new HttpError(404, "There is no active transfer");
  const runs = (await (await githubRequest(env, env.GITHUB_REPOSITORY, "/actions/workflows/drive-transfer.yml/runs?per_page=5")).json()).workflow_runs || [];
  const target = runs.find((run) => run.status !== "completed" && (!job.run_id || run.id === job.run_id));
  if (target) await githubRequest(env, env.GITHUB_REPOSITORY, `/actions/runs/${target.id}/cancel`, { method: "POST", allow: [409] });
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE transfer_jobs SET status = 'cancelled', finished_at = ?, updated_at = ?, current_file = NULL WHERE job_id = ?").bind(now, now, job.job_id),
    env.DB.prepare("INSERT INTO transfer_events (job_id, level, message, created_at) VALUES (?, 'warn', 'Transfer stopped from the dashboard', ?)").bind(job.job_id, now),
  ]);
  return json({ ok: true });
}

async function getTransfer(request, env) {
  const params = new URL(request.url).searchParams;
  const job = await env.DB.prepare("SELECT * FROM transfer_jobs ORDER BY created_at DESC LIMIT 1").first();
  if (!job) return json({ job: null, events: [], active: false, stalled: false });
  let after = Number(params.get("after") || 0);
  if (params.get("job") !== job.job_id || !Number.isSafeInteger(after) || after < 0) after = 0;
  const rows = after > 0
    ? await env.DB.prepare("SELECT id, level, message, created_at FROM transfer_events WHERE job_id = ? AND id > ? ORDER BY id ASC LIMIT 500").bind(job.job_id, after).all()
    : await env.DB.prepare(
      `SELECT id, level, message, created_at FROM (
         SELECT id, level, message, created_at FROM transfer_events WHERE job_id = ? ORDER BY id DESC LIMIT 400
       ) ORDER BY id ASC`).bind(job.job_id).all();
  const open = OPEN.includes(job.status);
  const fresh = Date.now() - Date.parse(job.updated_at) < STALE_MS;
  return json({ job, events: rows.results || [], active: open && fresh, stalled: open && !fresh });
}

// ------------------------------------------------------------ internal (GitHub Action -> dashboard)
function jobIdOf(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(value)) throw new HttpError(400, "Invalid job id");
  return value;
}

async function internal(request, env, path, url) {
  if (path === "/api/gh/internal/recordings" && request.method === "GET") {
    const after = url.searchParams.get("after") || "";
    const rows = after
      ? await env.DB.prepare(`SELECT drive_id, username, room_id, started_at, part_number, filename, file_size FROM recordings WHERE drive_id > ? ORDER BY drive_id ASC LIMIT 200`).bind(after).all()
      : await env.DB.prepare(`SELECT drive_id, username, room_id, started_at, part_number, filename, file_size FROM recordings ORDER BY drive_id ASC LIMIT 200`).all();
    return json({ recordings: rows.results || [] });
  }
  if (path === "/api/gh/internal/held" && request.method === "GET") {
    const after = url.searchParams.get("after") || "";
    const rows = after
      ? await env.DB.prepare(
        `SELECT id, username, room_id, started_at, part_number, filename, file_size
         FROM held_recordings WHERE id > ? ORDER BY id ASC LIMIT 200`,
      ).bind(after).all()
      : await env.DB.prepare(
        `SELECT id, username, room_id, started_at, part_number, filename, file_size
         FROM held_recordings ORDER BY id ASC LIMIT 200`,
      ).all();
    return json({ held: rows.results || [] });
  }
  if (path === "/api/gh/internal/transfer/start" && request.method === "POST") {
    const body = await readJson(request);
    const jobId = jobIdOf(body.job_id);
    const now = new Date().toISOString();
    const runId = Number.isSafeInteger(Number(body.run_id)) ? Number(body.run_id) : null;
    const runUrl = typeof body.run_url === "string" ? body.run_url.slice(0, 300) : null;
    await env.DB.prepare(
      `INSERT INTO transfer_jobs (job_id, status, accounts, run_id, run_url, created_at, started_at, updated_at)
       VALUES (?, 'scanning', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(job_id) DO UPDATE SET
         status = CASE WHEN transfer_jobs.status IN ('queued','scanning','running') THEN 'scanning' ELSE transfer_jobs.status END,
         run_id = excluded.run_id, run_url = excluded.run_url,
         started_at = COALESCE(transfer_jobs.started_at, excluded.started_at), updated_at = excluded.updated_at`,
    ).bind(jobId, String(body.accounts || "").slice(0, 2000), runId, runUrl, now, now, now).run();
    return json({ ok: true });
  }
  if (path === "/api/gh/internal/transfer/event" && request.method === "POST") {
    const body = await readJson(request);
    const jobId = jobIdOf(body.job_id);
    const now = new Date().toISOString();
    const sets = ["updated_at = ?"];
    const binds = [now];
    for (const key of ["total_files", "total_bytes", "done_files", "done_bytes", "failed_files", "skipped_files", "current_size"]) {
      if (body[key] === undefined) continue;
      const value = Number(body[key]);
      if (!Number.isFinite(value) || value < 0) throw new HttpError(400, `${key} is invalid`);
      sets.push(`${key} = ?`); binds.push(Math.round(value));
    }
    for (const key of ["current_pct", "bytes_per_second"]) {
      if (body[key] === undefined) continue;
      const value = Number(body[key]);
      if (!Number.isFinite(value) || value < 0) throw new HttpError(400, `${key} is invalid`);
      sets.push(`${key} = ?`); binds.push(key === "current_pct" ? Math.min(100, value) : value);
    }
    for (const [key, max] of [["current_file", 200], ["current_phase", 40]]) {
      if (typeof body[key] === "string") { sets.push(`${key} = ?`); binds.push(body[key].slice(0, max)); }
    }
    if (body.status !== undefined) {
      if (!["scanning", "running", "completed", "failed", "cancelled"].includes(body.status)) throw new HttpError(400, "status is invalid");
      sets.push("status = ?"); binds.push(body.status);
      if (TERMINAL.has(body.status)) { sets.push("finished_at = ?"); binds.push(now); }
    }
    const statements = [env.DB.prepare(
      `UPDATE transfer_jobs SET ${sets.join(", ")} WHERE job_id = ? AND status IN ('queued','scanning','running')`,
    ).bind(...binds, jobId)];
    if (typeof body.message === "string" && body.message) {
      const level = ["info", "ok", "warn", "error"].includes(body.level) ? body.level : "info";
      statements.push(env.DB.prepare("INSERT INTO transfer_events (job_id, level, message, created_at) VALUES (?, ?, ?, ?)")
        .bind(jobId, level, body.message.replace(/[\r\n]+/g, " ").slice(0, 300), now));
    }
    for (const filename of (Array.isArray(body.missing) ? body.missing : []).slice(0, 100)) {
      const match = NAME_PATTERN.exec(String(filename));
      if (match) statements.push(env.DB.prepare("INSERT OR REPLACE INTO transfer_missing (filename, username, noted_at) VALUES (?, ?, ?)")
        .bind(match[0], match[1].toLowerCase(), now));
    }
    if (Array.isArray(body.assets) && body.assets.length > 50) {
      throw new HttpError(400, "Too many GitHub assets in one update");
    }
    const assets = Array.isArray(body.assets) ? body.assets : body.asset ? [body.asset] : [];
    for (const asset of assets) {
      if (!asset || typeof asset !== "object") throw new HttpError(400, "GitHub asset is invalid");
      const match = NAME_PATTERN.exec(String(asset.filename || ""));
      if (!match || !Number.isSafeInteger(Number(asset.asset_id)) ||
          !Number.isSafeInteger(Number(asset.file_size)) || Number(asset.file_size) < 0) {
        throw new HttpError(400, "GitHub asset is invalid");
      }
      statements.push(env.DB.prepare(
        `INSERT INTO github_recordings (asset_id, release_tag, release_url, username, room_id, started_at, part_number,
           filename, download_url, file_size, duration_seconds, created_at, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT duration_seconds FROM recordings WHERE filename = ? LIMIT 1), 0), ?, ?)
         ON CONFLICT(asset_id) DO NOTHING`,
      ).bind(Number(asset.asset_id), String(asset.release_tag || "").slice(0, 200), String(asset.release_url || "").slice(0, 400),
        match[1].toLowerCase(), match[2], match[3], Number(match[4]), match[0],
        String(asset.download_url || "").slice(0, 600), Number(asset.file_size), match[0],
        String(asset.created_at || now), now));
    }
    statements.push(env.DB.prepare("DELETE FROM transfer_events WHERE id <= (SELECT COALESCE(MAX(id), 0) FROM transfer_events) - 1500"));
    await env.DB.batch(statements);
    const row = await env.DB.prepare("SELECT status FROM transfer_jobs WHERE job_id = ?").bind(jobId).first();
    return json({ ok: true, status: row?.status || null });
  }
  throw new HttpError(404, "Not found");
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (path.startsWith("/api/gh/internal/")) {
    await internalAuthorized(request, env);
    await ensureSchema(env);
    return internal(request, env, path, url);
  }
  if (!(await validSession(request, env.DASHBOARD_SESSION_SECRET))) throw new HttpError(401, "Please log in");
  await ensureSchema(env);
  if (path === "/api/gh/library" && request.method === "GET") return listLibrary(request, env);
  if (path === "/api/gh/library/sync" && request.method === "POST") {
    requireSameOrigin(request);
    return json(await syncLibrary(env));
  }
  if (path === "/api/gh/plan" && request.method === "GET") return json(await loadTransferPlan(env));
  if (path === "/api/gh/transfer" && request.method === "GET") return getTransfer(request, env);
  if (path === "/api/gh/transfer" && request.method === "POST") return startTransfer(request, env);
  if (path === "/api/gh/transfer/cancel" && request.method === "POST") return cancelTransfer(request, env);
  if (path === "/api/gh/transfer/retry-unavailable" && request.method === "POST") {
    requireSameOrigin(request);
    await env.DB.prepare("DELETE FROM transfer_missing").run();
    return json({ ok: true });
  }
  throw new HttpError(404, "Not found");
}

export async function onRequest({ request, env }) {
  try {
    return await handle(request, env);
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error("LIVEVAULT github request failed", error);
    return json({ error: `Request failed: ${error instanceof Error ? error.message : "unknown error"}` }, 500);
  }
}
