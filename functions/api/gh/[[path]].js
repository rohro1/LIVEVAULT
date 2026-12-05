const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function base64UrlToBytes(value) {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function hmacKey(secret) {
  if (!secret) throw new HttpError(503, "Dashboard session secret is not configured");
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

async function validSession(request, secret) {
  const cookie = request.headers.get("Cookie") || "";
  const match = cookie.match(/(?:^|;\s*)lv_session=(\d+)\.([A-Za-z0-9_-]+)/);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  try {
    return await crypto.subtle.verify(
      "HMAC",
      await hmacKey(secret),
      base64UrlToBytes(match[2]),
      new TextEncoder().encode(`lv1:${match[1]}`),
    );
  } catch {
    return false;
  }
}

function requireSameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin || origin !== new URL(request.url).origin) {
    throw new HttpError(403, "Request origin was rejected");
  }
}

function trackedUsername(value) {
  if (typeof value !== "string") throw new HttpError(400, "Username is required");
  const username = value.trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,24}$/.test(username)) {
    throw new HttpError(400, "Enter a valid TikTok username");
  }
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
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  let candidate = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const parts = Object.fromEntries(
      formatter.formatToParts(new Date(candidate)).map(({ type, value: part }) => [type, part]),
    );
    const represented = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const correction = target - represented;
    candidate += correction;
    if (!correction) break;
  }
  return new Date(candidate).toISOString();
}

// Same filter/sort/page rules as /api/recordings, but for the github_recordings table.
function libraryFilters(searchParams) {
  const clauses = [];
  const bindings = [];
  const account = searchParams.get("account") || "";
  if (account) {
    clauses.push("username = ?");
    bindings.push(trackedUsername(account));
  }

  const startedFrom = searchParams.get("started_from") || "";
  const startedTo = searchParams.get("started_to") || "";
  const uploadedFrom = searchParams.get("uploaded_from") || "";
  const uploadedTo = searchParams.get("uploaded_to") || "";
  for (const [label, value] of [
    ["Started", startedFrom],
    ["Started", startedTo],
    ["Uploaded", uploadedFrom],
    ["Uploaded", uploadedTo],
  ]) {
    if (value && !validDate(value)) throw new HttpError(400, `${label} date filter is invalid`);
  }
  if (startedFrom && startedTo && startedFrom > startedTo) {
    throw new HttpError(400, "Started date range is reversed");
  }
  if (uploadedFrom && uploadedTo && uploadedFrom > uploadedTo) {
    throw new HttpError(400, "Uploaded date range is reversed");
  }
  if (startedFrom) {
    clauses.push("substr(started_at, 1, 8) >= ?");
    bindings.push(startedFrom.replaceAll("-", ""));
  }
  if (startedTo) {
    clauses.push("substr(started_at, 1, 8) <= ?");
    bindings.push(startedTo.replaceAll("-", ""));
  }
  if (uploadedFrom) {
    clauses.push("created_at >= ?");
    bindings.push(newYorkDateBoundary(uploadedFrom));
  }
  if (uploadedTo) {
    const followingDate = new Date(
      Date.parse(`${uploadedTo}T00:00:00.000Z`) + 24 * 60 * 60 * 1000,
    ).toISOString().slice(0, 10);
    clauses.push("created_at < ?");
    bindings.push(newYorkDateBoundary(followingDate));
  }

  const part = searchParams.get("part") || "";
  if (part) {
    if (!/^\d{1,6}$/.test(part) || Number(part) < 1) {
      throw new HttpError(400, "Part filter must be a positive number");
    }
    clauses.push("part_number = ?");
    bindings.push(Number(part));
  }

  function metric(name, label, factor, maximum) {
    const raw = searchParams.get(name) || "";
    if (!raw) return null;
    if (!/^(?:\d+(?:\.\d{1,3})?|\.\d{1,3})$/.test(raw)) {
      throw new HttpError(400, `${label} filter must be a non-negative number`);
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value > maximum) {
      throw new HttpError(400, `${label} filter is outside the supported range`);
    }
    return value * factor;
  }

  const minSize = metric("size_min", "Minimum size", 1024 * 1024, 1_000_000);
  const maxSize = metric("size_max", "Maximum size", 1024 * 1024, 1_000_000);
  if (minSize !== null && maxSize !== null && minSize > maxSize) {
    throw new HttpError(400, "File size range is reversed");
  }
  if (minSize !== null) {
    clauses.push("file_size >= ?");
    bindings.push(minSize);
  }
  if (maxSize !== null) {
    clauses.push("file_size <= ?");
    bindings.push(maxSize);
  }

  const drive = (searchParams.get("drive") || "").trim();
  if (drive.length > 100) throw new HttpError(400, "File filter is too long");
  if (drive) {
    clauses.push("(instr(lower(filename), lower(?)) > 0 OR instr(lower(CAST(asset_id AS TEXT)), lower(?)) > 0)");
    bindings.push(drive, drive);
  }

  const minDuration = metric("duration_min", "Minimum duration", 60, 100_000);
  const maxDuration = metric("duration_max", "Maximum duration", 60, 100_000);
  if (minDuration !== null && maxDuration !== null && minDuration > maxDuration) {
    throw new HttpError(400, "Duration range is reversed");
  }
  if (minDuration !== null) {
    clauses.push("duration_seconds >= ?");
    bindings.push(minDuration);
  }
  if (maxDuration !== null) {
    clauses.push("duration_seconds <= ?");
    bindings.push(maxDuration);
  }

  const search = (searchParams.get("search") || "").trim();
  if (search.length > 100) throw new HttpError(400, "Search filter is too long");
  if (search) {
    const searchableColumns = [
      "username", "room_id", "started_at", "created_at", "part_number",
      "filename", "asset_id", "file_size", "duration_seconds", "release_tag",
    ];
    clauses.push(`(${searchableColumns
      .map((column) => `instr(lower(CAST(COALESCE(${column}, '') AS TEXT)), lower(?)) > 0`)
      .join(" OR ")})`);
    bindings.push(...searchableColumns.map(() => search));
  }

  const sort = searchParams.get("sort") || "uploaded_desc";
  const sortExpressions = {
    started_desc: "started_at DESC, username ASC, part_number ASC, asset_id DESC",
    started_asc: "started_at ASC, username ASC, part_number ASC, asset_id ASC",
    uploaded_desc: "created_at DESC, asset_id DESC",
    uploaded_asc: "created_at ASC, asset_id ASC",
  };
  if (!Object.hasOwn(sortExpressions, sort)) {
    throw new HttpError(400, "Recording sort order is invalid");
  }

  const rawPage = searchParams.get("page") || "1";
  if (!/^\d+$/.test(rawPage) || !Number.isSafeInteger(Number(rawPage)) ||
      Number(rawPage) < 1 || Number(rawPage) > 1_000_000) {
    throw new HttpError(400, "Recording page number is invalid");
  }

  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    bindings,
    sortExpression: sortExpressions[sort],
    requestedPage: Number(rawPage),
  };
}

let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS github_recordings (
      asset_id INTEGER PRIMARY KEY,
      release_tag TEXT NOT NULL,
      release_url TEXT NOT NULL,
      username TEXT NOT NULL,
      room_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      part_number INTEGER NOT NULL,
      filename TEXT NOT NULL,
      download_url TEXT NOT NULL,
      file_size INTEGER NOT NULL,
      duration_seconds REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      synced_at TEXT NOT NULL
    )`),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS github_recordings_created_at_idx ON github_recordings(created_at DESC)",
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS github_recordings_filename_idx ON github_recordings(filename)",
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS recordings_filename_idx ON recordings(filename)",
    ),
  ]);
  schemaReady = true;
}

async function githubRequest(env, repo, path, allow = []) {
  if (!env.GITHUB_PAT || !repo) throw new HttpError(503, "GitHub integration is not configured");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new HttpError(500, "GitHub repository configuration is invalid");
  }
  const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
    headers: {
      Authorization: `Bearer ${env.GITHUB_PAT}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "LIVEVAULT-dashboard",
    },
  });
  if (!response.ok && !allow.includes(response.status)) {
    throw new HttpError(502, `GitHub request failed (HTTP ${response.status})`);
  }
  return response;
}

const SYNC_KEY = "github_library_sync";
const NAME_PATTERN = /^(.+)_(\d+)_(\d{8}_\d{6})_part(\d{3,})\.mp4$/;

function libraryRepository(env) {
  return env.GITHUB_LIBRARY_REPOSITORY || env.GITHUB_REPOSITORY;
}

async function readSyncState(env) {
  const row = await env.DB.prepare(
    "SELECT value FROM dashboard_settings WHERE key = ?",
  ).bind(SYNC_KEY).first();
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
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
   release_tag = excluded.release_tag,
   release_url = excluded.release_url,
   username = excluded.username,
   room_id = excluded.room_id,
   started_at = excluded.started_at,
   part_number = excluded.part_number,
   filename = excluded.filename,
   download_url = excluded.download_url,
   file_size = excluded.file_size,
   created_at = excluded.created_at,
   synced_at = excluded.synced_at`;

async function syncLibrary(env) {
  const repo = libraryRepository(env);
  const previous = await readSyncState(env);
  if (previous?.at && Date.now() - Date.parse(previous.at) < 30_000) {
    return { ok: true, skipped: true, ...previous, synced_at: previous.at };
  }

  let budget = 40;
  let truncated = false;
  let releaseCount = 0;
  const assets = [];

  for (let page = 1; page <= 10; page++) {
    if (budget <= 0) { truncated = true; break; }
    budget--;
    const releases = await (
      await githubRequest(env, repo, `/releases?per_page=100&page=${page}`)
    ).json();
    if (!Array.isArray(releases)) throw new HttpError(502, "GitHub returned an invalid release list");
    for (const release of releases) {
      releaseCount++;
      let list = Array.isArray(release.assets) ? release.assets : [];
      if (list.length >= 30) {
        list = [];
        for (let assetPage = 1; ; assetPage++) {
          if (budget <= 0) { truncated = true; break; }
          budget--;
          const chunk = await (
            await githubRequest(
              env, repo, `/releases/${release.id}/assets?per_page=100&page=${assetPage}`,
            )
          ).json();
          if (!Array.isArray(chunk)) break;
          list.push(...chunk);
          if (chunk.length < 100) break;
        }
      }
      for (const asset of list) {
        const match = NAME_PATTERN.exec(asset?.name || "");
        if (!match || asset.state !== "uploaded") continue;
        assets.push({
          asset_id: asset.id,
          release_tag: release.tag_name || "",
          release_url: release.html_url || "",
          username: match[1].toLowerCase(),
          room_id: match[2],
          started_at: match[3],
          part_number: Number(match[4]),
          filename: asset.name,
          download_url: asset.browser_download_url || "",
          file_size: Number(asset.size) || 0,
          created_at: asset.created_at || asset.updated_at || new Date().toISOString(),
        });
      }
    }
    if (releases.length < 100) break;
    if (page === 10) truncated = true;
  }

  const syncedAt = new Date().toISOString();
  const statements = [];
  for (let i = 0; i < assets.length; i += 300) {
    statements.push(
      env.DB.prepare(UPSERT_SQL).bind(syncedAt, JSON.stringify(assets.slice(i, i + 300))),
    );
  }
  statements.push(env.DB.prepare(
    `UPDATE github_recordings
     SET duration_seconds = (
       SELECT r.duration_seconds FROM recordings r
       WHERE r.filename = github_recordings.filename AND r.duration_seconds > 0 LIMIT 1)
     WHERE duration_seconds <= 0 AND EXISTS (
       SELECT 1 FROM recordings r
       WHERE r.filename = github_recordings.filename AND r.duration_seconds > 0)`,
  ));
  if (!truncated) {
    statements.push(
      env.DB.prepare("DELETE FROM github_recordings WHERE synced_at < ?").bind(syncedAt),
    );
  }
  statements.push(env.DB.prepare(
    `INSERT INTO dashboard_settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).bind(SYNC_KEY, JSON.stringify({
    at: syncedAt, truncated, assets: assets.length, releases: releaseCount, repository: repo,
  })));
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
  return {
    ok: true, synced_at: syncedAt, truncated, assets: assets.length, releases: releaseCount,
  };
}

async function listLibrary(request, env) {
  const filters = libraryFilters(new URL(request.url).searchParams);
  const [totalRow, usernamesResult, state] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS count FROM github_recordings ${filters.where}`)
      .bind(...filters.bindings).first(),
    env.DB.prepare(
      "SELECT DISTINCT username FROM github_recordings ORDER BY username COLLATE NOCASE",
    ).all(),
    readSyncState(env),
  ]);
  const total = Number(totalRow?.count || 0);
  const pageSize = 15;
  const pages = Math.ceil(total / pageSize);
  const page = Math.min(filters.requestedPage, Math.max(1, pages));
  const rows = await env.DB.prepare(
    `SELECT asset_id, username, room_id, started_at, part_number, filename, download_url,
            release_url, release_tag, file_size, duration_seconds, created_at
     FROM github_recordings ${filters.where}
     ORDER BY ${filters.sortExpression}
     LIMIT ? OFFSET ?`,
  ).bind(...filters.bindings, pageSize, (page - 1) * pageSize).all();
  const syncedAt = state?.at || null;
  return json({
    recordings: rows.results || [],
    total,
    page,
    page_size: pageSize,
    pages,
    usernames: (usernamesResult.results || []).map((row) => row.username),
    synced_at: syncedAt,
    stale: !syncedAt || Date.now() - Date.parse(syncedAt) > 10 * 60_000,
    truncated: Boolean(state?.truncated),
  });
}

// ---------------------------------------------------------------- transfer log
const logCache = new Map();

function parseLog(text) {
  const lines = [];
  const stats = {
    transferred: 0, skipped_missing: null, skipped_oversized: null, has_more: null,
    mode: null, account: null, bytes: 0,
  };
  let isTransfer = false;
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const line = raw.replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/, "").trimEnd();
    if (!/^(UPLOAD|RESULT|WARNING):/.test(line) && !/^##\[(error|warning)\]/.test(line)) continue;
    if (/destination=GitHub|transferred from Drive to GitHub/.test(line)) isTransfer = true;
    if (/^RESULT: recording transferred from Drive to GitHub/.test(line)) stats.transferred++;
    const bytes = /status=complete .*size_bytes=(\d+)/.exec(line);
    if (bytes) stats.bytes += Number(bytes[1]);
    const batch = /batch complete; account=([^;]+); mode=([^;]+);.*skipped_oversized=(\d+); skipped_missing=(\d+); has_more=(true|false)/
      .exec(line);
    if (batch) {
      stats.account = batch[1];
      stats.mode = batch[2];
      stats.skipped_oversized = Number(batch[3]);
      stats.skipped_missing = Number(batch[4]);
      stats.has_more = batch[5] === "true";
    }
    lines.push(line.slice(0, 300));
  }
  return { lines: lines.slice(-400), stats, isTransfer };
}

async function fetchRunLog(env, run) {
  const repo = env.GITHUB_REPOSITORY;
  const jobs = await (
    await githubRequest(env, repo, `/actions/runs/${run.id}/jobs?per_page=5`, [404])
  ).json().catch(() => ({}));
  const job = (jobs.jobs || [])[0];
  if (!job) return null;
  const response = await githubRequest(env, repo, `/actions/jobs/${job.id}/logs`, [404, 410]);
  if (!response.ok) return null;
  return parseLog((await response.text()).slice(-500_000));
}

async function cachedRunLog(env, run) {
  if (logCache.has(run.id)) return logCache.get(run.id);
  const parsed = await fetchRunLog(env, run);
  if (logCache.size > 40) logCache.clear();
  logCache.set(run.id, parsed);
  return parsed;
}

function summarizeRun(run) {
  return {
    id: run.id,
    status: run.status,
    conclusion: run.conclusion,
    created_at: run.created_at,
    updated_at: run.updated_at,
    url: run.html_url,
  };
}

async function transfers(request, env) {
  const wantLog = new URL(request.url).searchParams.get("log") === "1";
  const result = {
    generated_at: new Date().toISOString(),
    run: null,
    last_transfer: null,
    library: { dashboard_total: 0, in_library: 0, matched: 0 },
    lines: [],
    note: null,
  };

  const counts = await env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM recordings) AS dashboard_total,
       (SELECT COUNT(*) FROM github_recordings) AS in_library,
       (SELECT COUNT(*) FROM recordings
          WHERE filename IN (SELECT filename FROM github_recordings)) AS matched`,
  ).first();
  result.library = {
    dashboard_total: Number(counts?.dashboard_total || 0),
    in_library: Number(counts?.in_library || 0),
    matched: Number(counts?.matched || 0),
  };

  if (!env.GITHUB_PAT || !env.GITHUB_REPOSITORY) {
    result.note = "GitHub integration is not configured, so transfer runs cannot be read.";
    return json(result);
  }

  let runs;
  try {
    const response = await githubRequest(
      env, env.GITHUB_REPOSITORY, "/actions/workflows/drive-admin.yml/runs?per_page=10",
    );
    runs = (await response.json()).workflow_runs || [];
  } catch (error) {
    result.note = error instanceof Error ? error.message : "Could not read workflow runs";
    return json(result);
  }

  const active = runs.find((run) => run.status !== "completed");
  result.run = active ? summarizeRun(active) : runs[0] ? summarizeRun(runs[0]) : null;

  let transferRun = null;
  for (const run of runs.filter((item) => item.status === "completed").slice(0, 4)) {
    try {
      const parsed = await cachedRunLog(env, run);
      if (parsed?.isTransfer) { transferRun = { run, parsed }; break; }
    } catch {
      break;
    }
  }
  if (transferRun) {
    result.last_transfer = { run: summarizeRun(transferRun.run), stats: transferRun.parsed.stats };
  }

  if (wantLog) {
    let activeParsed = null;
    if (active) {
      try { activeParsed = await fetchRunLog(env, active); } catch { activeParsed = null; }
    }
    if (activeParsed?.lines.length) {
      result.lines = activeParsed.lines;
    } else if (transferRun) {
      result.lines = transferRun.parsed.lines;
      if (active) {
        result.note = "A run is in progress. GitHub publishes its log when the run finishes; showing the last completed transfer run.";
      }
    } else {
      result.note = "No Drive-to-GitHub transfer run was found in the last 10 drive-admin runs.";
    }
  }
  return json(result);
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (!(await validSession(request, env.DASHBOARD_SESSION_SECRET))) {
    throw new HttpError(401, "Please log in");
  }
  await ensureSchema(env);
  if (path === "/api/gh/library" && request.method === "GET") return listLibrary(request, env);
  if (path === "/api/gh/library/sync" && request.method === "POST") {
    requireSameOrigin(request);
    return json(await syncLibrary(env));
  }
  if (path === "/api/gh/transfers" && request.method === "GET") return transfers(request, env);
  throw new HttpError(404, "Not found");
}

export async function onRequest({ request, env }) {
  try {
    return await handle(request, env);
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error("LIVEVAULT library request failed", error);
    return json({ error: "Request failed; check the Cloudflare Worker logs" }, 500);
  }
}
