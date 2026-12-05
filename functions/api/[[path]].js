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

function bytesToBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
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

async function issueSession(secret) {
  const expires = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const payload = `lv1:${expires}`;
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    new TextEncoder().encode(payload),
  );
  return `${expires}.${bytesToBase64Url(new Uint8Array(signature))}`;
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

function constantTimeEqual(left, right) {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  let mismatch = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    mismatch |= (a[i] || 0) ^ (b[i] || 0);
  }
  return mismatch === 0;
}

async function readJson(request) {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > 8192) {
    throw new HttpError(413, "Request body is too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON");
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

function driveAccountName(value = "drive1") {
  if (typeof value !== "string" || !/^[a-z0-9_-]{1,32}$/.test(value)) {
    throw new HttpError(400, "Drive account is invalid");
  }
  return value;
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

function recordingFilters(searchParams, source = "drive") {
  const clauses = [];
  const bindings = [];
  const isGitHub = source === "github";
  const storageIdColumn = isGitHub ? "object_key" : "drive_id";
  const account = searchParams.get("account") || "";
  if (account) {
    clauses.push("username = ?");
    bindings.push(trackedUsername(account));
  }
  const driveAccount = searchParams.get("drive_account") || "";
  if (driveAccount && !isGitHub) {
    clauses.push("drive_account = ?");
    bindings.push(driveAccountName(driveAccount));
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
    if (value && !validDate(value)) {
      throw new HttpError(400, `${label} date filter is invalid`);
    }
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
  if (drive.length > 100) throw new HttpError(400, "Drive filter is too long");
  if (drive) {
    clauses.push(`(instr(lower(filename), lower(?)) > 0 OR instr(lower(${storageIdColumn}), lower(?)) > 0)`);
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
      "username",
      "room_id",
      "started_at",
      "created_at",
      "part_number",
      "filename",
      storageIdColumn,
      "file_size",
      "duration_seconds",
      ...(isGitHub ? ["reason"] : []),
    ];
    clauses.push(`(${searchableColumns
      .map((column) => `instr(lower(CAST(COALESCE(${column}, '') AS TEXT)), lower(?)) > 0`)
      .join(" OR ")})`);
    bindings.push(...searchableColumns.map(() => search));
  }

  const sort = searchParams.get("sort") || "uploaded_desc";
  const sortExpressions = {
    started_desc: `started_at DESC, username ASC, part_number ASC, ${storageIdColumn} DESC`,
    started_asc: `started_at ASC, username ASC, part_number ASC, ${storageIdColumn} ASC`,
    uploaded_desc: `created_at DESC, ${storageIdColumn} DESC`,
    uploaded_asc: `created_at ASC, ${storageIdColumn} ASC`,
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

async function hmacHex(value, secret) {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret),
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function checkLoginRate(request, env) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await hmacHex(ip, env.DASHBOARD_SESSION_SECRET);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("DELETE FROM login_attempts WHERE window_start < ?")
    .bind(now - 86400).run();
  const row = await env.DB.prepare(
    "SELECT window_start, failures FROM login_attempts WHERE ip_hash = ?",
  ).bind(ipHash).first();
  if (row && now - row.window_start < 900 && row.failures >= 10) {
    throw new HttpError(429, "Too many login attempts; try again in 15 minutes");
  }
  return { ipHash, row, now };
}

async function login(request, env) {
  requireSameOrigin(request);
  if (!env.DASHBOARD_PASSWORD || !env.DASHBOARD_SESSION_SECRET) {
    throw new HttpError(503, "Dashboard login is not configured");
  }
  const rate = await checkLoginRate(request, env);
  const body = await readJson(request);
  const submitted = typeof body.password === "string" ? body.password : "";
  const expectedDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(env.DASHBOARD_PASSWORD),
  );
  const submittedDigest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(submitted),
  );
  const valid = constantTimeEqual(
    bytesToBase64Url(new Uint8Array(expectedDigest)),
    bytesToBase64Url(new Uint8Array(submittedDigest)),
  );
  if (!valid) {
    const first = !rate.row || rate.now - rate.row.window_start >= 900;
    await env.DB.prepare(
      `INSERT INTO login_attempts (ip_hash, window_start, failures) VALUES (?, ?, 1)
       ON CONFLICT(ip_hash) DO UPDATE SET
         window_start = CASE WHEN ? THEN excluded.window_start ELSE window_start END,
         failures = CASE WHEN ? THEN 1 ELSE failures + 1 END`,
    ).bind(rate.ipHash, rate.now, first ? 1 : 0, first ? 1 : 0).run();
    throw new HttpError(401, "Incorrect password");
  }
  await env.DB.prepare("DELETE FROM login_attempts WHERE ip_hash = ?").bind(rate.ipHash).run();
  const session = await issueSession(env.DASHBOARD_SESSION_SECRET);
  return json({ ok: true }, 200, {
    "Set-Cookie": `lv_session=${session}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`,
  });
}

async function githubRequest(env, path, method = "GET", body, allowNotFound = false) {
  if (!env.GITHUB_PAT || !env.GITHUB_REPOSITORY) {
    throw new HttpError(503, "GitHub integration is not configured");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY)) {
    throw new HttpError(500, "GitHub repository configuration is invalid");
  }
  const response = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.GITHUB_PAT}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
      "User-Agent": "LIVEVAULT-dashboard",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok && !(allowNotFound && response.status === 404)) {
    throw new HttpError(502, `GitHub integration failed (HTTP ${response.status})`);
  }
  return response;
}

async function syncTracked(env) {
  const rows = await env.DB.prepare(
    "SELECT username FROM accounts WHERE active = 1 ORDER BY username",
  ).all();
  const value = (rows.results || []).map((row) => row.username).join(",");
  let response = await githubRequest(env, "/actions/variables/TRACKED", "GET", undefined, true);
  if (response.status === 404) {
    response = await githubRequest(env, "/actions/variables", "POST", {
      name: "TRACKED",
      value,
    });
  } else {
    response = await githubRequest(env, "/actions/variables/TRACKED", "PATCH", {
      name: "TRACKED",
      value,
    });
  }
  if (!response.ok) throw new HttpError(502, `GitHub variable update failed (HTTP ${response.status})`);
}

async function dispatchMonitor(env, username = null) {
  const response = await githubRequest(
    env,
    "/actions/workflows/monitor.yml/dispatches",
    "POST",
    {
      ref: "main",
      ...(username ? { inputs: { target_username: username } } : {}),
    },
  );
  if (response.status !== 204) {
    throw new HttpError(502, `Monitor dispatch failed (HTTP ${response.status})`);
  }
}

async function queueManualMonitor(env, username = null) {
  const now = Math.floor(Date.now() / 1000);
  const result = await env.DB.prepare(
    `INSERT INTO monitor_manual_dispatches (scope, dispatched_at) VALUES ('manual', ?)
     ON CONFLICT(scope) DO UPDATE SET dispatched_at = excluded.dispatched_at
     WHERE monitor_manual_dispatches.dispatched_at <= ?`,
  ).bind(now, now - 60).run();
  if (!result.meta.changes) {
    const previous = await env.DB.prepare(
      "SELECT dispatched_at FROM monitor_manual_dispatches WHERE scope = 'manual'",
    ).first();
    const retrySeconds = Math.max(1, (previous?.dispatched_at || now) + 60 - now);
    throw new HttpError(429, `Please wait ${retrySeconds} seconds before another manual status check`);
  }
  await dispatchMonitor(env, username);
}

async function dispatchDriveMaintenance(env, action, driveId = null, mode = null) {
  const response = await githubRequest(
    env,
    "/actions/workflows/drive-admin.yml/dispatches",
    "POST",
    {
      ref: "main",
      inputs: {
        action,
        ...(driveId ? { drive_id: driveId } : {}),
        ...(mode ? { transfer_mode: mode } : {}),
      },
    },
  );
  if (response.status !== 204) {
    throw new HttpError(502, `Drive action dispatch failed (HTTP ${response.status})`);
  }
}

async function initializeAccounts(env) {
  const initialized = await env.DB.prepare(
    "SELECT value FROM dashboard_settings WHERE key = 'accounts_initialized'",
  ).first();
  if (initialized) return;

  const response = await githubRequest(
    env,
    "/actions/variables/TRACKED",
    "GET",
    undefined,
    true,
  );
  const value = response.status === 404 ? "" : (await response.json()).value || "";
  const usernames = [...new Set(
    value.split(",").map((item) => item.trim()).filter(Boolean).map(trackedUsername),
  )];
  const statements = usernames.map((username) =>
    env.DB.prepare("INSERT OR IGNORE INTO accounts (username, active) VALUES (?, 1)")
      .bind(username),
  );
  statements.push(
    env.DB.prepare(
      "INSERT OR IGNORE INTO dashboard_settings (key, value) VALUES ('accounts_initialized', '1')",
    ),
  );
  await env.DB.batch(statements);
}

async function accountList(env) {
  const rows = await env.DB.prepare(
    `SELECT accounts.username, accounts.active, accounts.created_at,
           account_status.online, account_status.recorder_status,
           account_status.recording_started_at, account_status.checked_at,
           account_status.last_online_at,
           (SELECT recordings.drive_account
            FROM recordings
            WHERE recordings.username = accounts.username
            ORDER BY recordings.created_at DESC
            LIMIT 1) AS latest_drive_account
    FROM accounts LEFT JOIN account_status USING (username)
    ORDER BY accounts.username`,
  ).all();
  return (rows.results || []).map((row) => ({
    username: row.username,
    active: row.active === 1,
    created_at: row.created_at,
    online: row.online === null ? null : row.online === 1,
    recorder_status: row.recorder_status || "idle",
    recording_started_at: row.recording_started_at,
    checked_at: row.checked_at,
    last_online_at: row.last_online_at,
  }));
}

async function workflowDiagnostics(env, workflow) {
  try {
    const response = await githubRequest(
      env,
      `/actions/workflows/${workflow}.yml/runs?per_page=20`,
    );
    const result = await response.json();
    const remaining = response.headers.get("X-RateLimit-Remaining");
    const limit = response.headers.get("X-RateLimit-Limit");
    const reset = response.headers.get("X-RateLimit-Reset");
    return {
      status: "ok",
      rate_limit: remaining && limit && reset
        ? { remaining: Number(remaining), limit: Number(limit), reset_at: Number(reset) }
        : null,
      runs: (result.workflow_runs || []).map((run) => ({
        status: run.status,
        conclusion: run.conclusion,
        created_at: run.created_at,
        updated_at: run.updated_at,
        url: run.html_url,
      })),
    };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Workflow status request failed",
      runs: [],
    };
  }
}

async function diagnostics(env) {
  const result = {
    generated_at: new Date().toISOString(),
    cloudflare: { status: "ok" },
    d1: { status: "unknown" },
    integrations: {
      github_pat: Boolean(env.GITHUB_PAT),
      github_repository: Boolean(env.GITHUB_REPOSITORY),
      dashboard_ingest_token: Boolean(env.DASHBOARD_API_TOKEN),
      host_key_secret: Boolean(env.HOST_KEY_SECRET),
    },
    tracking_sync: { status: "not_checked" },
    workflows: {
      monitor: { status: "not_checked", runs: [] },
      recorder: { status: "not_checked", runs: [] },
    },
  };

  try {
    const counts = await env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM accounts) AS accounts,
         (SELECT COUNT(*) FROM recordings) AS recordings,
         (SELECT MAX(checked_at) FROM account_status) AS last_account_check`,
    ).first();
    result.d1 = {
      status: "ok",
      accounts: counts.accounts,
      recordings: counts.recordings,
      last_account_check: counts.last_account_check,
    };
  } catch (error) {
    result.d1 = {
      status: "error",
      message: error instanceof Error ? error.message : "D1 query failed",
    };
  }

  if (env.GITHUB_PAT && env.GITHUB_REPOSITORY) {
    const [monitor, recorder] = await Promise.all([
      workflowDiagnostics(env, "monitor"),
      workflowDiagnostics(env, "record"),
    ]);
    result.workflows.monitor = monitor;
    result.workflows.recorder = recorder;
    try {
      const [databaseAccounts, trackedResponse] = await Promise.all([
        env.DB.prepare("SELECT username FROM accounts WHERE active = 1 ORDER BY username").all(),
        githubRequest(env, "/actions/variables/TRACKED", "GET", undefined, true),
      ]);
      const databaseTracked = (databaseAccounts.results || [])
        .map((row) => row.username.toLowerCase())
        .sort();
      const githubTracked = trackedResponse.status === 404
        ? []
        : ((await trackedResponse.json()).value || "")
          .split(",")
          .map((username) => username.trim().replace(/^@/, "").toLowerCase())
          .filter(Boolean)
          .sort();
      result.tracking_sync = {
        status: JSON.stringify(databaseTracked) === JSON.stringify(githubTracked)
          ? "synced"
          : "mismatch",
        dashboard_accounts: databaseTracked.length,
        github_accounts: githubTracked.length,
      };
    } catch (error) {
      result.tracking_sync = {
        status: "error",
        message: error instanceof Error ? error.message : "Tracking sync check failed",
      };
    }
  }
  return json({ diagnostics: result });
}

async function internalAuthorized(request, env) {
  if (!env.DASHBOARD_API_TOKEN) throw new HttpError(503, "Dashboard ingest is not configured");
  const supplied = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/, "");
  if (!constantTimeEqual(supplied, env.DASHBOARD_API_TOKEN)) {
    throw new HttpError(401, "Dashboard ingest authorization failed");
  }
}

async function internalRecording(request, env) {
  await internalAuthorized(request, env);
  const body = await readJson(request);
  const username = trackedUsername(body.username);
  const fields = ["drive_id", "room_id", "started_at", "filename", "drive_url"];
  if (fields.some((key) => typeof body[key] !== "string" || !body[key])) {
    throw new HttpError(400, "Recording metadata is incomplete");
  }
  if (!/^\d{8}_\d{6}$/.test(body.started_at) || !Number.isInteger(body.part_number) ||
      body.part_number < 1 || !Number.isInteger(body.file_size) || body.file_size < 1 ||
      typeof body.duration_seconds !== "number" ||
      !Number.isFinite(body.duration_seconds) || body.duration_seconds <= 0) {
    throw new HttpError(400, "Recording metadata is invalid");
  }
  let driveUrl;
  try {
    driveUrl = new URL(body.drive_url);
  } catch {
    throw new HttpError(400, "Drive link is invalid");
  }
  if (driveUrl.protocol !== "https:" || driveUrl.hostname !== "drive.google.com") {
    throw new HttpError(400, "Drive link is invalid");
  }
  const driveAccount = driveAccountName(body.drive_account);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO recordings
     (drive_id, username, room_id, started_at, part_number, filename, drive_url, file_size,
      duration_seconds, drive_account)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    body.drive_id,
    username,
    body.room_id,
    body.started_at,
    body.part_number,
    body.filename,
    driveUrl.toString(),
    body.file_size,
    body.duration_seconds,
    driveAccount,
  ).run();
  await addActivity(env, username, `Uploaded ${body.filename}`);
  return json({ ok: true }, 201);
}

async function addActivity(env, username, message) {
  const safeMessage = message.replace(/[\r\n]/g, " ").slice(0, 200);
  await env.DB.prepare(
    "INSERT INTO activity_logs (username, message) VALUES (?, ?)",
  ).bind(username || null, safeMessage).run();
  if (Math.random() < 0.05) {
    await env.DB.prepare(
      "DELETE FROM activity_logs WHERE id <= (SELECT MAX(id) FROM activity_logs) - 500",
    ).run();
  }
}

async function logAccountLifecycle(env, username, action, message) {
  const occurredAt = new Date().toISOString();
  console.log(JSON.stringify({
    event: "account_lifecycle",
    action,
    username,
    occurred_at: occurredAt,
  }));
  await addActivity(env, username, message);
}

async function internalStatus(request, env) {
  await internalAuthorized(request, env);
  const body = await readJson(request);
  const username = trackedUsername(body.username);
  const validStatuses = new Set(["queued", "recording", "idle", "error"]);
  if (
    (typeof body.online !== "boolean" && body.online !== null) ||
    !validStatuses.has(body.recorder_status) ||
    typeof body.message !== "string" ||
    body.message.length > 200
  ) {
    throw new HttpError(400, "Account status is invalid");
  }
  const account = await env.DB.prepare(
    "SELECT active FROM accounts WHERE username = ?",
  ).bind(username).first();
  if (!account) {
    await addActivity(env, username, body.message);
    return json({ ok: true, skipped: true }, 202);
  }
  const recorderStatus = account.active ? body.recorder_status : "idle";
  await env.DB.prepare(
    `INSERT INTO account_status
       (username, online, recorder_status, recording_started_at, checked_at)
     VALUES (
       ?, ?, ?, CASE WHEN ? = 1 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END,
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     )
     ON CONFLICT(username) DO UPDATE SET
       recording_started_at = CASE
         WHEN excluded.recorder_status = 'recording' AND excluded.online = 1
           AND account_status.recorder_status = 'recording' AND account_status.online = 1
           THEN account_status.recording_started_at
         WHEN excluded.recorder_status = 'recording' AND excluded.online = 1
           THEN excluded.recording_started_at
         ELSE NULL
       END,
       online = excluded.online,
       recorder_status = excluded.recorder_status,
       checked_at = excluded.checked_at,
       last_online_at = CASE
         WHEN excluded.online = 1 THEN excluded.checked_at
         ELSE account_status.last_online_at
       END`,
  ).bind(
    username,
    body.online === null ? null : body.online ? 1 : 0,
    recorderStatus,
    recorderStatus === "recording" && body.online === true ? 1 : 0,
  ).run();
  await addActivity(env, username, body.message);
  return json({ ok: true });
}

// LIVEVAULT in-site playback (multi-drive): stream a recording from whichever Drive holds it
const DRIVE_TOKEN_NAMES = [
  "DRIVE_REFRESH_TOKEN",
  ...Array.from({ length: 8 }, (_, i) => `DRIVE${i + 2}_REFRESH_TOKEN`),
];
const driveTokenCache = new Map();
const driveFileOwner = new Map();

async function driveAccessToken(env, name, force = false) {
  const cached = driveTokenCache.get(name);
  if (!force && cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.DRIVE_CLIENT_ID,
      client_secret: env.DRIVE_CLIENT_SECRET,
      refresh_token: env[name],
      grant_type: "refresh_token",
    }),
  });
  if (!response.ok) throw new Error(`oauth ${response.status}`);
  const data = await response.json();
  if (!data.access_token) throw new Error("oauth returned no token");
  driveTokenCache.set(name, {
    token: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  });
  return data.access_token;
}

async function streamRecording(request, env, rawId) {
  const dest = request.headers.get("Sec-Fetch-Dest");
  if (dest === "document" || dest === "iframe" || dest === "embed" || dest === "object") {
    throw new HttpError(403, "Recordings can only be played inside the dashboard");
  }
  let driveId;
  try {
    driveId = decodeURIComponent(rawId);
  } catch {
    throw new HttpError(400, "Recording id is invalid");
  }
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(driveId)) throw new HttpError(400, "Recording id is invalid");
  const recording = await env.DB.prepare(
    "SELECT drive_id FROM recordings WHERE drive_id = ?",
  ).bind(driveId).first();
  if (!recording) throw new HttpError(404, "Recording was not found");

  const names = DRIVE_TOKEN_NAMES.filter((name) => env[name]);
  if (!env.DRIVE_CLIENT_ID || !env.DRIVE_CLIENT_SECRET || !names.length) {
    throw new HttpError(
      503,
      "In-site playback is not configured; add the Drive OAuth secrets to Cloudflare Pages",
    );
  }
  const known = driveFileOwner.get(driveId);
  names.sort((a, b) => (b === known) - (a === known));

  const range = request.headers.get("Range");
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveId)}?alt=media&supportsAllDrives=true`;
  let authFailures = 0;
  for (const name of names) {
    let upstream = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let token;
      try {
        token = await driveAccessToken(env, name, attempt === 1);
      } catch {
        authFailures += 1;
        upstream = null;
        break;
      }
      const headers = { Authorization: `Bearer ${token}`, "User-Agent": "LIVEVAULT-dashboard" };
      if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
      upstream = await fetch(url, { headers });
      if (upstream.status !== 401) break;
      driveTokenCache.delete(name);
    }
    if (!upstream) continue;
    if ([200, 206, 416].includes(upstream.status)) {
      driveFileOwner.set(driveId, name);
      const out = new Headers({
        "Content-Type": "video/mp4",
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
      });
      for (const header of ["Content-Length", "Content-Range"]) {
        const value = upstream.headers.get(header);
        if (value) out.set(header, value);
      }
      return new Response(upstream.body, { status: upstream.status, headers: out });
    }
    upstream.body?.cancel().catch(() => {});
    if ([401, 403, 404].includes(upstream.status)) continue;
    throw new HttpError(502, `Google Drive playback failed (HTTP ${upstream.status})`);
  }
  if (authFailures === names.length) {
    throw new HttpError(
      502,
      "Google sign-in failed for the configured Drives; a refresh token may have been revoked or expired",
    );
  }
  throw new HttpError(404, "This recording is no longer available in Google Drive");
}

// LIVEVAULT live viewing: relay a tracked account's live stream to the dashboard
const LIVE_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const LIVE_PREFERENCE = ["hd", "hd_60", "sd", "origin", "uhd", "uhd_60", "ld", "md"];

function liveStreamOptions(room) {
  const options = [];
  if (!room || typeof room !== "object") return options;
  for (const [key, codec] of [["streamData", "h264"], ["hevcStreamData", "hevc"]]) {
    let stream = room[key];
    let pull;
    let raw;
    try {
      if (typeof stream === "string") stream = JSON.parse(stream);
      pull = stream && stream.pull_data;
      if (typeof pull === "string") pull = JSON.parse(pull);
      raw = pull && pull.stream_data;
      if (typeof raw === "string") raw = JSON.parse(raw);
    } catch {
      continue;
    }
    const data = raw && raw.data;
    if (!data || typeof data !== "object") continue;
    for (const [quality, rendition] of Object.entries(data)) {
      const main = rendition && rendition.main;
      if (!main || typeof main !== "object") continue;
      for (const fmt of ["flv", "hls"]) {
        if (typeof main[fmt] === "string" && main[fmt]) {
          options.push({ codec, quality, fmt, url: main[fmt] });
        }
      }
    }
  }
  return options;
}

async function liveStreamUrl(username, requestedQuality = "auto") {
  const statusUrl =
    "https://www.tiktok.com/api-live/user/room/?aid=1988&uniqueId=" +
    encodeURIComponent(username) + "&sourceType=54";

  let response;
  try {
    response = await fetch(statusUrl, {
      headers: {
        "User-Agent": LIVE_UA,
        Accept: "application/json, text/plain, */*",
        Referer: `https://www.tiktok.com/@${encodeURIComponent(username)}/live`,
      },
    });
  } catch {
    throw new HttpError(502, "Could not reach TikTok from the server");
  }

  if (!response.ok) {
    throw new HttpError(
      502,
      response.status === 403
        ? "TikTok refused the request from the server (HTTP 403)"
        : `TikTok status request failed (HTTP ${response.status})`,
    );
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new HttpError(502, "TikTok returned an unreadable response");
  }

  const data = payload && payload.data;
  const user = data && data.user;
  if (!user || typeof user.status !== "number") {
    throw new HttpError(
      502,
      "TikTok status response did not include a valid user status; the account's live state could not be verified.",
    );
  }
  if (user.status === 4) {
    throw new HttpError(404, "This account is not live right now");
  }

  const allowed = ["auto", "360p", "480p", "720p", "1080p"];
  if (!allowed.includes(requestedQuality)) {
    throw new HttpError(400, "Unsupported video quality");
  }

  // mpegts.js supports H.264 and HEVC FLV; prefer the broadly supported H.264.
  const options = liveStreamOptions(data.liveRoom);
  const choices = options.filter(
    option =>
      option.fmt === "flv" &&
      typeof option.url === "string" &&
      option.url.length > 0
  );

  if (!choices.length) {
    throw new HttpError(
      404,
      options.some(option => option.fmt === "hls")
        ? "TikTok provided HLS only. The dashboard preview requires FLV, but the recorder can capture HLS."
        : "TikTok's response did not include streamData or hevcStreamData playback URLs accessible to this request."
    );
  }

  const h264Choices = choices.filter(option => option.codec === "h264");
  const playableChoices = h264Choices.length
    ? h264Choices
    : choices.filter(option => option.codec === "hevc");

  const tiers = {
    ld: 1,
    md: 1,
    sd: 2,
    hd: 3,
    hd_60: 3,
    uhd: 4,
    uhd_60: 4,
    origin: 4,
  };

  const tier = quality => tiers[quality.toLowerCase()] ?? 0;

  const targets = {
    auto: 4,
    "360p": 1,
    "480p": 2,
    "720p": 3,
    "1080p": 4,
  };

  const target = targets[requestedQuality];

  // Deduplicate quality names and prefer the highest available
  // rendition at or below the requested tier.
  const unique = new Map();
  for (const option of playableChoices) {
    const key = option.quality.toLowerCase();
    const existing = unique.get(key);
    if (!existing) unique.set(key, option);
  }

  const available = [...unique.values()].sort(
    (a, b) => tier(b.quality) - tier(a.quality)
  );

  const eligible = available.filter(
    option => tier(option.quality) <= target && tier(option.quality) > 0
  );

  // If no rendition exists below the requested tier, use the
  // closest available higher rendition instead.
  const selected = eligible.length
    ? eligible[0]
    : available.find(option => tier(option.quality) > 0) || available[0];

  let url;
  try {
    url = new URL(selected.url);
  } catch {
    throw new HttpError(502, "TikTok returned an invalid stream address");
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new HttpError(502, "TikTok returned an invalid stream address");
  }

  return {
    url: url.toString(),
    quality: selected.quality,
    codec: selected.codec,
    format: selected.fmt,
    availableQualities: available.map(option => option.quality),
  };
}

async function relayLive(request, env, rawUsername) {
  const dest = request.headers.get("Sec-Fetch-Dest");
  if (dest === "document" || dest === "iframe" || dest === "embed" || dest === "object") {
    throw new HttpError(403, "Live video can only be watched inside the dashboard");
  }
  let username;
  try {
    username = trackedUsername(decodeURIComponent(rawUsername));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "Username is invalid");
  }
  const account = await env.DB.prepare(
    "SELECT active FROM accounts WHERE username = ?",
  ).bind(username).first();
  if (!account) throw new HttpError(404, "Account is not tracked");

  const requestedQuality = new URL(request.url).searchParams.get("quality") || "auto";
  const selectedStream = await liveStreamUrl(username, requestedQuality);
  let upstream;
  try {
    upstream = await fetch(selectedStream.url, {
      headers: { "User-Agent": LIVE_UA, Referer: "https://www.tiktok.com/" },
      signal: request.signal,
    });
  } catch {
    throw new HttpError(502, "Could not open the live stream");
  }
  if (!upstream.ok || !upstream.body) {
    try { await upstream.body?.cancel(); } catch {}
    throw new HttpError(502, `TikTok stream request failed (HTTP ${upstream.status})`);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": "video/x-flv",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Live-Quality": selectedStream.quality,
      "X-Live-Codec": selectedStream.codec,
    },
  });
}

// LIVEVAULT:day-player
function newYorkDateOf(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date).map(({ type, value: part }) => [type, part]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function startedDateOf(stamp) {
  return /^\d{8}_\d{6}$/.test(stamp)
    ? `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`
    : null;
}

function playBasis(searchParams) {
  const basis = searchParams.get("basis") || "started";
  if (basis !== "started" && basis !== "uploaded") {
    throw new HttpError(400, "Day grouping must be started or uploaded");
  }
  return basis;
}

async function playlistParts(env, account) {
  await ensureHeldTable(env);
  const [driveRows, heldRows] = await Promise.all([
    env.DB.prepare(
      `SELECT room_id, started_at, part_number, filename, file_size, duration_seconds,
              created_at, drive_id
       FROM recordings WHERE username = ?
       ORDER BY created_at DESC LIMIT 5000`,
    ).bind(account).all(),
    env.DB.prepare(
      `SELECT id, room_id, started_at, part_number, filename, file_size, duration_seconds,
              created_at
       FROM held_recordings WHERE username = ?
       ORDER BY created_at DESC LIMIT 5000`,
    ).bind(account).all(),
  ]);
  const byPart = new Map();
  const add = (row, storage) => {
    const key = `${row.room_id}\u001f${row.started_at}\u001f${row.part_number}`;
    const current = byPart.get(key);
    if (
      !current ||
      (storage === "github" && current.storage !== "github") ||
      (storage === current.storage && String(row.created_at) > String(current.created_at))
    ) {
      byPart.set(key, { ...row, storage });
    }
  };
  for (const row of driveRows.results || []) add(row, "drive");
  for (const row of heldRows.results || []) add(row, "github");
  return [...byPart.values()].sort(
    (a, b) => a.started_at.localeCompare(b.started_at) ||
      a.part_number - b.part_number ||
      a.room_id.localeCompare(b.room_id),
  );
}

async function playDays(env, searchParams) {
  const account = trackedUsername(searchParams.get("account") || "");
  const basis = playBasis(searchParams);
  const rows = await playlistParts(env, account);
  const days = new Map();
  for (const row of rows) {
    const date = basis === "uploaded" ? newYorkDateOf(row.created_at) : startedDateOf(row.started_at);
    if (!date) continue;
    const day = days.get(date) || { date, parts: 0, total_seconds: 0, starts: new Set() };
    day.parts += 1;
    day.total_seconds += Number(row.duration_seconds) > 0 ? Number(row.duration_seconds) : 0;
    day.starts.add(row.started_at);
    days.set(date, day);
  }
  return json({
    days: [...days.values()]
      .sort((a, b) => b.date.localeCompare(a.date))
      .slice(0, 366)
      .map((day) => ({
        date: day.date,
        parts: day.parts,
        sessions: day.starts.size,
        total_seconds: day.total_seconds,
      })),
  });
}

async function playDay(env, searchParams) {
  const account = trackedUsername(searchParams.get("account") || "");
  const date = searchParams.get("date") || "";
  if (!validDate(date)) throw new HttpError(400, "Day is invalid");
  const basis = playBasis(searchParams);
  const rows = await playlistParts(env, account);
  const parts = rows.filter((row) => {
    const itemDate = basis === "uploaded"
      ? newYorkDateOf(row.created_at)
      : startedDateOf(row.started_at);
    return itemDate === date;
  }).map((row) => ({
    src: row.storage === "github"
      ? `/api/held/${encodeURIComponent(row.id)}/stream`
      : `/api/stream/${encodeURIComponent(row.drive_id)}`,
    session: row.started_at,
    part_number: row.part_number,
    filename: row.filename,
    file_size: row.file_size,
    duration_seconds: row.duration_seconds,
    created_at: row.created_at,
    storage: row.storage,
  }));
  return json({
    account,
    date,
    basis,
    total_seconds: parts.reduce(
      (sum, part) => sum + (Number(part.duration_seconds) > 0 ? Number(part.duration_seconds) : 0),
      0,
    ),
    parts,
  });
}

// LIVEVAULT:held-uploads
const HELD_ID = /^held_[0-9a-f]{24}$/;
let heldTableReady = false;

async function ensureHeldTable(env) {
  if (heldTableReady) return;
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS held_recordings (
        id TEXT PRIMARY KEY,
        object_key TEXT NOT NULL,
        username TEXT NOT NULL,
        room_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        part_number INTEGER NOT NULL,
        filename TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        duration_seconds REAL NOT NULL DEFAULT 0,
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )`,
    ),
    env.DB.prepare(
      "CREATE INDEX IF NOT EXISTS held_recordings_created_at_idx ON held_recordings(created_at DESC)",
    ),
  ]);
  heldTableReady = true;
}

function heldRegistration(body) {
  const username = trackedUsername(body.username);
  if (typeof body.id !== "string" || !HELD_ID.test(body.id)) {
    throw new HttpError(400, "Held recording ID is invalid");
  }
  if (typeof body.room_id !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(body.room_id)) {
    throw new HttpError(400, "Held recording room is invalid");
  }
  if (typeof body.started_at !== "string" || !/^\d{8}_\d{6}$/.test(body.started_at)) {
    throw new HttpError(400, "Held recording start time is invalid");
  }
  if (!Number.isInteger(body.part_number) || body.part_number < 1) {
    throw new HttpError(400, "Held recording part number is invalid");
  }
  if (typeof body.filename !== "string" || !/^[A-Za-z0-9._-]{1,200}\.mp4$/.test(body.filename)) {
    throw new HttpError(400, "Held recording filename is invalid");
  }
  if (typeof body.duration_seconds !== "number" || !Number.isFinite(body.duration_seconds) ||
      body.duration_seconds <= 0) {
    throw new HttpError(400, "Held recording duration is invalid");
  }
  if (!Number.isSafeInteger(body.asset_id) || body.asset_id < 1 ||
      !Number.isSafeInteger(body.file_size) || body.file_size < 1) {
    throw new HttpError(400, "Held recording file reference is invalid");
  }
  return {
    id: body.id,
    username,
    room_id: body.room_id,
    started_at: body.started_at,
    part_number: body.part_number,
    filename: body.filename,
    duration_seconds: body.duration_seconds,
    asset_id: body.asset_id,
    file_size: body.file_size,
    reason: typeof body.reason === "string" ? body.reason.slice(0, 100) : "Google Drive storage full",
  };
}

async function listHeld(env, includeAsset = false) {
  const rows = await env.DB.prepare(
    `SELECT id, object_key AS asset_id, username, room_id, started_at, part_number, filename,
            file_size, duration_seconds, reason, created_at
     FROM held_recordings ORDER BY created_at DESC`,
  ).all();
  return (rows.results || []).map((row) => {
    if (includeAsset) return row;
    const { asset_id: _hidden, ...rest } = row;
    return rest;
  });
}

async function heldStorageStatus(env, held) {
  const sizes = held.map((item) => Number(item.file_size)).filter(Number.isFinite);
  const storage = {
    status: "not_configured",
    used_bytes: sizes.reduce((sum, size) => sum + size, 0),
    item_count: held.length,
    largest_file_bytes: sizes.reduce((largest, size) => Math.max(largest, size), 0),
    max_asset_bytes: 2 * 1024 ** 3 - 1,
    total_limit_bytes: null,
    repository_private: null,
    message: "Configure GITHUB_PAT and GITHUB_REPOSITORY to enable GitHub storage.",
  };
  if (!env.GITHUB_PAT || !env.GITHUB_REPOSITORY) return storage;
  try {
    const response = await githubRequest(env, "", "GET");
    const repository = await response.json();
    storage.status = "connected";
    storage.repository_private = repository.private === true;
    storage.message = repository.private === false
      ? "Repository is public. Videos stay in an unpublished draft release, which GitHub only lists to users with push access. Do not publish the LIVEVAULT held recordings release."
      : "GitHub repository is reachable.";
    if (held.length) {
      try {
        await githubRequest(
          env,
          `/releases/assets/${encodeURIComponent(held[0].asset_id)}`,
          "GET",
        );
      } catch (error) {
        storage.status = "error";
        const statusMatch = error instanceof Error && error.message.match(/HTTP (\d+)/);
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
        storage.message = statusCode === 403
          ? "GitHub can access the repository but denied access to its held video assets (HTTP 403). Give GITHUB_PAT Contents: Read access to this repository, then update the Cloudflare Pages secret."
          : statusCode === 404
            ? "GitHub can access the repository but could not find a registered video asset (HTTP 404). Check the held release asset and its ID."
            : error instanceof Error
              ? `GitHub can access the repository but could not verify held-video access: ${error.message}`
              : "GitHub can access the repository but could not verify held-video access.";
      }
    }
  } catch (error) {
    storage.status = "error";
    storage.message = error instanceof Error
      ? error.message
      : "GitHub storage could not be checked.";
  }
  return storage;
}

async function deleteHeldRow(env, id) {
  const row = await env.DB.prepare(
    "SELECT username, filename FROM held_recordings WHERE id = ?",
  ).bind(id).first();
  if (!row) return false;
  await env.DB.prepare("DELETE FROM held_recordings WHERE id = ?").bind(id).run();
  await addActivity(env, row.username, `Held recording ${row.filename} removed from GitHub storage`);
  return true;
}

async function internalHeldRoute(request, env, path) {
  await ensureHeldTable(env);
  const method = request.method;
  if (path === "/api/internal/held" && method === "GET") {
    return json({ held: await listHeld(env, true) });
  }
  if (path === "/api/internal/held/register" && method === "POST") {
    const held = heldRegistration(await readJson(request));
    await env.DB.prepare(
      `INSERT OR REPLACE INTO held_recordings
       (id, object_key, username, room_id, started_at, part_number, filename, file_size,
        duration_seconds, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      held.id, String(held.asset_id), held.username, held.room_id, held.started_at,
      held.part_number, held.filename, held.file_size, held.duration_seconds, held.reason,
    ).run();
    await addActivity(env, held.username, `Stored ${held.filename} in GitHub storage`);
    return json({ ok: true }, 201);
  }
  const match = path.match(/^\/api\/internal\/held\/(held_[0-9a-f]{24})$/);
  if (match && method === "DELETE") {
    return (await deleteHeldRow(env, match[1]))
      ? json({ ok: true })
      : json({ ok: true, skipped: true }, 202);
  }
  return null;
}

async function streamHeld(request, env, id) {
  const row = await env.DB.prepare(
    `SELECT object_key, username, room_id, started_at, part_number
     FROM held_recordings WHERE id = ?`,
  ).bind(id).first();
  if (!row) throw new HttpError(404, "Held recording was not found");
  if (!env.GITHUB_PAT || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPOSITORY || "")) {
    throw new HttpError(503, "GitHub integration is not configured");
  }
  const driveFallback = async () => {
    const copy = await env.DB.prepare(
      `SELECT drive_id FROM recordings
       WHERE username = ? AND room_id = ? AND started_at = ? AND part_number = ?
       ORDER BY created_at DESC LIMIT 1`,
    ).bind(row.username, row.room_id, row.started_at, row.part_number).first();
    return copy ? streamRecording(request, env, copy.drive_id) : null;
  };
  const range = request.headers.get("Range");
  const rangeHeader = range && /^bytes=\d*-\d*$/.test(range) ? { Range: range } : {};
  let first;
  try {
    first = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases/assets/${encodeURIComponent(row.object_key)}`,
      {
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          Accept: "application/octet-stream",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "LIVEVAULT-dashboard",
          ...rangeHeader,
        },
      },
    );
  } catch {
    const fallback = await driveFallback();
    if (fallback) return fallback;
    throw new HttpError(502, "GitHub playback failed and no Google Drive copy is available");
  }
  const respondWithVideo = (upstream) => {
    const headers = new Headers({
      "Content-Type": "video/mp4",
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, max-age=300",
    });
    for (const name of ["Content-Length", "Content-Range"]) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(request.method === "HEAD" ? null : upstream.body, {
      status: upstream.status,
      headers,
    });
  };
  if ([200, 206, 416].includes(first.status)) {
    return respondWithVideo(first);
  }
  const location = first.headers.get("Location");
  if (![301, 302, 303, 307, 308].includes(first.status) || !location) {
    const fallback = await driveFallback();
    if (fallback) return fallback;
    const message = first.status === 403
      ? 'GitHub denied access to the held video (HTTP 403). Ensure GITHUB_PAT has "Contents: Read" access to this repository, then update the Cloudflare Pages secret.'
      : first.status === 401
        ? "GitHub rejected GITHUB_PAT (HTTP 401). Check that the Cloudflare Pages secret is a valid, unexpired token with access to this repository."
        : first.status === 404
          ? "GitHub could not find the held release asset (HTTP 404). Check that its registered asset still exists in the unpublished release."
          : `GitHub could not provide the held file (HTTP ${first.status}).`;
    throw new HttpError(
      502,
      message,
    );
  }
  let signedUrl;
  try {
    signedUrl = new URL(location);
  } catch {
    signedUrl = null;
  }
  if (
    signedUrl?.protocol !== "https:" ||
    !["release-assets.githubusercontent.com", "objects.githubusercontent.com"]
      .includes(signedUrl.hostname)
  ) {
    const fallback = await driveFallback();
    if (fallback) return fallback;
    throw new HttpError(502, "GitHub returned an invalid video download URL");
  }
  let upstream;
  try {
    upstream = await fetch(signedUrl, {
      headers: rangeHeader,
    });
  } catch {
    const fallback = await driveFallback();
    if (fallback) return fallback;
    throw new HttpError(502, "GitHub download failed and no Google Drive copy is available");
  }
  if (![200, 206, 416].includes(upstream.status)) {
    const fallback = await driveFallback();
    if (fallback) return fallback;
    throw new HttpError(502, `GitHub download failed (HTTP ${upstream.status})`);
  }
  return respondWithVideo(upstream);
}

async function heldSessionRoute(request, env, path) {
  await ensureHeldTable(env);
  const method = request.method;
  if (path === "/api/held" && method === "GET") {
    const stored = await listHeld(env, true);
    const filters = recordingFilters(new URL(request.url).searchParams, "github");
    const driveMatched = `NOT EXISTS (
      SELECT 1 FROM recordings r
      WHERE r.username = held_recordings.username
        AND r.room_id = held_recordings.room_id
        AND r.started_at = held_recordings.started_at
        AND r.part_number = held_recordings.part_number
        AND r.filename = held_recordings.filename
        AND r.file_size = held_recordings.file_size
    )`;
    const visibleWhere = filters.where
      ? `${filters.where} AND ${driveMatched}`
      : `WHERE ${driveMatched}`;
    const totalResult = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM held_recordings ${visibleWhere}`,
    ).bind(...filters.bindings).first();
    const total = Number(totalResult?.count || 0);
    const pages = Math.ceil(total / 15);
    const page = Math.min(filters.requestedPage, Math.max(1, pages));
    const rows = await env.DB.prepare(
      `SELECT id, username, room_id, started_at, part_number, filename, file_size,
              duration_seconds, reason, created_at
       FROM held_recordings ${visibleWhere}
       ORDER BY ${filters.sortExpression}
       LIMIT ? OFFSET ?`,
    ).bind(...filters.bindings, 15, (page - 1) * 15).all();
    const held = (rows.results || []).map(({ asset_id: _hidden, ...item }) => item);
    return json({
      held,
      total,
      page,
      page_size: 15,
      pages,
      storage: await heldStorageStatus(env, stored),
    });
  }
  if (path === "/api/held/copy-all" && method === "POST") {
    requireSameOrigin(request);
    await dispatchDriveMaintenance(env, "held-to-drive", null, "copy");
    return json({ ok: true, queued: true }, 202);
  }
  if (path === "/api/held/move-all" && method === "POST") {
    requireSameOrigin(request);
    await dispatchDriveMaintenance(env, "held-to-drive", null, "move");
    return json({ ok: true, queued: true }, 202);
  }
  const match = path.match(/^\/api\/held\/(held_[0-9a-f]{24})(?:\/(stream|copy|move))?$/);
  if (!match) return null;
  const id = match[1];
  const action = match[2] || "";
  if (action === "stream" && (method === "GET" || method === "HEAD")) {
    return streamHeld(request, env, id);
  }
  const exists = async () => Boolean(await env.DB.prepare(
    "SELECT id FROM held_recordings WHERE id = ?",
  ).bind(id).first());
  if ((action === "copy" || action === "move") && method === "POST") {
    requireSameOrigin(request);
    if (!(await exists())) throw new HttpError(404, "Held recording was not found");
    await dispatchDriveMaintenance(env, "held-to-drive", id, action);
    return json({ ok: true, queued: true }, 202);
  }
  if (action === "" && method === "DELETE") {
    requireSameOrigin(request);
    if (!(await exists())) throw new HttpError(404, "Held recording was not found");
    await dispatchDriveMaintenance(env, "held-delete", id);
    return json({ ok: true, queued: true }, 202);
  }
  return null;
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/api/login" && request.method === "POST") return login(request, env);
  if (path === "/api/internal/recordings" && request.method === "POST") {
    return internalRecording(request, env);
  }
  if (
    path === "/api/internal/recordings/transfer-to-github" &&
    request.method === "GET"
  ) {
    await internalAuthorized(request, env);
    const searchParams = new URL(request.url).searchParams;
    const driveAccount = driveAccountName(searchParams.get("drive_account") || "drive1");
    const after = searchParams.get("after") || "";
    if (after && !/^[A-Za-z0-9_-]{10,200}$/.test(after)) {
      throw new HttpError(400, "Drive recording cursor is invalid");
    }
    const clauses = ["drive_account = ?"];
    const bindings = [driveAccount];
    if (after) {
      clauses.push("drive_id > ?");
      bindings.push(after);
    }
    const rows = await env.DB.prepare(
      `SELECT drive_id, username, room_id, started_at, part_number, filename,
              file_size, duration_seconds, drive_account
       FROM recordings WHERE ${clauses.join(" AND ")}
       ORDER BY drive_id ASC LIMIT 200`,
    ).bind(...bindings).all();
    return json({ recordings: rows.results || [] });
  }
  if (path === "/api/internal/accounts" && request.method === "GET") {
    await internalAuthorized(request, env);
    const rows = await env.DB.prepare(
      "SELECT username FROM accounts ORDER BY username COLLATE NOCASE",
    ).all();
    return json({
      usernames: (rows.results || []).map((row) => row.username),
    });
  }
  if (path.startsWith("/api/internal/accounts/") && request.method === "GET") {
    await internalAuthorized(request, env);
    const username = trackedUsername(
      decodeURIComponent(path.slice("/api/internal/accounts/".length)),
    );
    const account = await env.DB.prepare(
      "SELECT active FROM accounts WHERE username = ?",
    ).bind(username).first();
    return json({ active: account?.active === 1 });
  }
  if (path === "/api/internal/recordings/organize" && request.method === "GET") {
    await internalAuthorized(request, env);
    const searchParams = new URL(request.url).searchParams;
    const after = searchParams.get("after");
    const driveAccount = driveAccountName(searchParams.get("drive_account") || "drive1");
    const clauses = ["drive_account = ?"];
    const bindings = [driveAccount];
    if (after) {
      clauses.push("drive_id > ?");
      bindings.push(after);
    }
    const rows = await env.DB.prepare(
      `SELECT drive_id, username, started_at, filename
       FROM recordings WHERE ${clauses.join(" AND ")}
       ORDER BY drive_id ASC LIMIT 200`,
    ).bind(...bindings).all();
    return json({ recordings: rows.results || [] });
  }
  if (path === "/api/internal/recordings/missing-duration" && request.method === "GET") {
    await internalAuthorized(request, env);
    const searchParams = new URL(request.url).searchParams;
    const after = searchParams.get("after");
    const driveAccount = driveAccountName(searchParams.get("drive_account") || "drive1");
    const clauses = [
      "(duration_seconds IS NULL OR duration_seconds <= 0)",
      "drive_account = ?",
    ];
    const bindings = [driveAccount];
    if (after) {
      clauses.push("drive_id > ?");
      bindings.push(after);
    }
    const rows = await env.DB.prepare(
      `SELECT drive_id, username, filename
       FROM recordings WHERE ${clauses.join(" AND ")}
       ORDER BY drive_id ASC LIMIT 200`,
    ).bind(...bindings).all();
    return json({ recordings: rows.results || [] });
  }
  if (path.startsWith("/api/internal/recordings/") && request.method === "PATCH") {
    await internalAuthorized(request, env);
    const driveId = decodeURIComponent(path.slice("/api/internal/recordings/".length));
    const body = await readJson(request);
    if (!driveId || typeof body.duration_seconds !== "number" ||
        !Number.isFinite(body.duration_seconds) || body.duration_seconds <= 0) {
      throw new HttpError(400, "Recording duration update is invalid");
    }
    const result = await env.DB.prepare(
      "UPDATE recordings SET duration_seconds = ? WHERE drive_id = ? AND (duration_seconds IS NULL OR duration_seconds <= 0)",
    ).bind(body.duration_seconds, driveId).run();
    if (!result.meta.changes) return json({ ok: true, skipped: true }, 202);
    return json({ ok: true });
  }
  if (path.startsWith("/api/internal/recordings/") && request.method === "GET") {
    await internalAuthorized(request, env);
    const driveId = decodeURIComponent(path.slice("/api/internal/recordings/".length));
    const recording = await env.DB.prepare(
      `SELECT drive_id, username, room_id, started_at, part_number, filename, file_size,
              duration_seconds, drive_account
       FROM recordings WHERE drive_id = ?`,
    ).bind(driveId).first();
    if (!recording) throw new HttpError(404, "Recording was not found");
    return json(recording);
  }
  if (path.startsWith("/api/internal/recordings/") && request.method === "DELETE") {
    await internalAuthorized(request, env);
    const driveId = decodeURIComponent(path.slice("/api/internal/recordings/".length));
    const recording = await env.DB.prepare(
      "SELECT username, filename FROM recordings WHERE drive_id = ?",
    ).bind(driveId).first();
    if (!recording) return json({ ok: true, skipped: true }, 202);
    await env.DB.prepare("DELETE FROM recordings WHERE drive_id = ?").bind(driveId).run();
    await addActivity(env, recording.username, `Deleted recording ${recording.filename}`);
    return json({ ok: true });
  }
  if (path.startsWith("/api/internal/held")) {
    await internalAuthorized(request, env);
    const heldResult = await internalHeldRoute(request, env, path);
    if (heldResult) return heldResult;
  }
  if (path === "/api/internal/status" && request.method === "POST") {
    return internalStatus(request, env);
  }
  if (path === "/api/internal/drive-storage" && request.method === "POST") {
    await internalAuthorized(request, env);
    const body = await readJson(request);
    const account = driveAccountName(body.account);
    const storageKey = `drive_storage:${account}`;
    const checkedAt = new Date().toISOString();
    let value;
    if (body.error !== undefined) {
      if (typeof body.error !== "string" || !body.error.trim() || body.error.length > 200) {
        throw new HttpError(400, "Storage error must be 1-200 characters");
      }
      let previousRow = await env.DB.prepare(
        "SELECT value FROM dashboard_settings WHERE key = ?",
      ).bind(storageKey).first();
      if (!previousRow && account === "drive1") {
        previousRow = await env.DB.prepare(
          "SELECT value FROM dashboard_settings WHERE key = 'drive_storage'",
        ).first();
      }
      const previous = previousRow?.value ? JSON.parse(previousRow.value) : null;
      value = JSON.stringify({
        account,
        status: "error",
        error: body.error.replace(/[\r\n]/g, " ").slice(0, 200),
        usage_bytes: previous?.usage_bytes ?? null,
        limit_bytes: previous?.limit_bytes ?? null,
        updated_at: previous?.updated_at ?? null,
        checked_at: checkedAt,
      });
    } else {
      if (typeof body.usage_bytes !== "number" ||
          !Number.isFinite(body.usage_bytes) || body.usage_bytes < 0) {
        throw new HttpError(400, "usage_bytes must be a non-negative number");
      }
      const limitBytes = body.limit_bytes === null || body.limit_bytes === undefined
        ? null
        : Number(body.limit_bytes);
      if (limitBytes !== null || body.limit_bytes !== undefined) {
        if (limitBytes !== null && (!Number.isFinite(limitBytes) || limitBytes < 0)) {
          throw new HttpError(400, "limit_bytes must be null or a non-negative number");
        }
      }
      value = JSON.stringify({
        account,
        status: "ok",
        error: null,
        usage_bytes: body.usage_bytes,
        limit_bytes: limitBytes,
        account_email: typeof body.account_email === "string"
          ? body.account_email.trim().slice(0, 200) || null : null,
        account_name: typeof body.account_name === "string"
          ? body.account_name.trim().slice(0, 200) || null : null,
        updated_at: checkedAt,
        checked_at: checkedAt,
      });
    }
    await env.DB.prepare(
      `INSERT INTO dashboard_settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(storageKey, value).run();
    return json({ ok: true });
  }
  if (path === "/api/logout" && request.method === "POST") {
    requireSameOrigin(request);
    return json({ ok: true }, 200, {
      "Set-Cookie": "lv_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0",
    });
  }
  if (!path.startsWith("/api/")) throw new HttpError(404, "Not found");
  if (!(await validSession(request, env.DASHBOARD_SESSION_SECRET))) {
    throw new HttpError(401, "Please log in");
  }

  const legacyStreamMatch = path.match(/^\/api\/stream\/([A-Za-z0-9_-]{10,200})$/);
  if (legacyStreamMatch && (request.method === "GET" || request.method === "HEAD")) {
    return streamRecording(request, env, legacyStreamMatch[1]);
  }
  if (path === "/api/play/days" && request.method === "GET") {
    return playDays(env, url.searchParams);
  }
  if (path === "/api/play/day" && request.method === "GET") {
    return playDay(env, url.searchParams);
  }
  if (path.startsWith("/api/held")) {
    const heldResult = await heldSessionRoute(request, env, path);
    if (heldResult) return heldResult;
  }
  if (path === "/api/diagnostics" && request.method === "GET") {
    return diagnostics(env);
  }
  if (path === "/api/accounts" && request.method === "GET") {
    await initializeAccounts(env);
    return json({ accounts: await accountList(env) });
  }
  if (path === "/api/accounts" && request.method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    const username = trackedUsername(body.username);
    const existing = await env.DB.prepare(
      `SELECT accounts.active, account_status.checked_at
       FROM accounts LEFT JOIN account_status USING (username)
       WHERE accounts.username = ?`,
    ).bind(username).first();
    const wasActive = existing?.active === 1;
    await env.DB.prepare(
      `INSERT INTO accounts (username, active) VALUES (?, 1)
       ON CONFLICT(username) DO UPDATE SET active = 1`,
    )
      .bind(username).run();
    if (!wasActive) {
      await logAccountLifecycle(env, username, existing ? "resumed" : "added",
        existing ? "Account monitoring resumed" : "Account added; monitoring enabled");
    }
    await syncTracked(env);
    const checkedAt = existing?.checked_at ? Date.parse(existing.checked_at) : NaN;
    const statusIsStale = !Number.isFinite(checkedAt) || Date.now() - checkedAt >= 5 * 60_000;
    const shouldCheckNow = !existing || existing.active !== 1 || statusIsStale;
    if (shouldCheckNow) {
      try {
        await queueManualMonitor(env, username);
      } catch (error) {
        const detail = error instanceof Error ? error.message : "GitHub API request failed";
        if (!wasActive) {
          await logAccountLifecycle(
            env,
            username,
            "status_check_failed",
            `Account saved; immediate status check could not be queued: ${detail}`,
          );
        }
        throw new HttpError(
          error instanceof HttpError ? error.status : 502,
          `Account was saved, but its immediate status check could not be queued: ${detail}`,
        );
      }
      if (!wasActive) {
        await logAccountLifecycle(
          env,
          username,
          "status_check_queued",
          "Immediate account status check queued",
        );
      }
    }
    return json({ ok: true, check_queued: shouldCheckNow }, 201);
  }
  if (path === "/api/accounts/bulk" && request.method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    if (typeof body.active !== "boolean") {
      throw new HttpError(400, "Active must be true or false");
    }
    const active = body.active ? 1 : 0;
    const rows = await env.DB.prepare(
      "SELECT username FROM accounts WHERE active != ? ORDER BY username",
    ).bind(active).all();
    const changedAccounts = rows.results || [];
    if (!changedAccounts.length) {
      return json({ ok: true, changed: 0, check_queued: false });
    }
    await env.DB.prepare("UPDATE accounts SET active = ? WHERE active != ?")
      .bind(active, active).run();
    if (!body.active) {
      await env.DB.prepare(
        "UPDATE account_status SET recorder_status = 'idle', recording_started_at = NULL",
      ).run();
    }
    for (const { username } of changedAccounts) {
      await logAccountLifecycle(
        env,
        username,
        body.active ? "resumed" : "paused",
        body.active ? "All account monitoring resumed" : "All account monitoring paused",
      );
    }
    await syncTracked(env);
    if (!body.active) {
      return json({ ok: true, changed: changedAccounts.length, check_queued: false });
    }
    try {
      await queueManualMonitor(env);
      return json({ ok: true, changed: changedAccounts.length, check_queued: true });
    } catch (error) {
      if (error instanceof HttpError && error.status === 429) {
        return json({
          ok: true,
          changed: changedAccounts.length,
          check_queued: false,
          check_message: error.message,
        });
      }
      throw error;
    }
  }
  if (path === "/api/monitor" && request.method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    const username = body.username === undefined || body.username === null || body.username === ""
      ? null
      : trackedUsername(body.username);
    if (username) {
      const account = await env.DB.prepare(
        "SELECT active FROM accounts WHERE username = ?",
      ).bind(username).first();
      if (!account || account.active !== 1) {
        throw new HttpError(404, "Active tracked account was not found");
      }
    }
    await queueManualMonitor(env, username);
    return json({ ok: true, queued: true, username }, 202);
  }
  if (path === "/api/accounts-bulk" && request.method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    if (typeof body.active !== "boolean") throw new HttpError(400, "Active must be true or false");
    const flag = body.active ? 1 : 0;
    const result = await env.DB.prepare("UPDATE accounts SET active = ? WHERE active != ?")
      .bind(flag, flag).run();
    if (!body.active) {
      await env.DB.prepare(
        "UPDATE account_status SET recorder_status = 'idle', recording_started_at = NULL",
      ).run();
    }
    await logAccountLifecycle(
      env, null,
      body.active ? "resumed_all" : "paused_all",
      body.active ? "All accounts resumed" : "All accounts paused",
    );
    await syncTracked(env);
    let checkQueued = false;
    if (body.active) {
      try { await queueManualMonitor(env, null); checkQueued = true; } catch {}
    }
    return json({ ok: true, changed: result.meta.changes || 0, check_queued: checkQueued });
  }
  if (path.startsWith("/api/accounts/") && request.method === "PATCH") {
    requireSameOrigin(request);
    const username = trackedUsername(decodeURIComponent(path.slice("/api/accounts/".length)));
    const body = await readJson(request);
    if (typeof body.active !== "boolean") throw new HttpError(400, "Active must be true or false");
    const result = await env.DB.prepare("UPDATE accounts SET active = ? WHERE username = ?")
      .bind(body.active ? 1 : 0, username).run();
    if (!result.meta.changes) throw new HttpError(404, "Account was not found");
    if (!body.active) {
      await env.DB.prepare(
        "UPDATE account_status SET recorder_status = 'idle', recording_started_at = NULL WHERE username = ?",
      ).bind(username).run();
    }
    await logAccountLifecycle(
      env,
      username,
      body.active ? "resumed" : "paused",
      body.active ? "Account monitoring resumed" : "Account monitoring paused",
    );
    await syncTracked(env);
    return json({ ok: true });
  }
  if (path.startsWith("/api/accounts/") && request.method === "DELETE") {
    requireSameOrigin(request);
    const username = trackedUsername(decodeURIComponent(path.slice("/api/accounts/".length)));
    const result = await env.DB.prepare("DELETE FROM accounts WHERE username = ?")
      .bind(username).run();
    if (!result.meta.changes) throw new HttpError(404, "Account was not found");
    await env.DB.prepare("DELETE FROM account_status WHERE username = ?")
      .bind(username).run();
    await logAccountLifecycle(
      env,
      username,
      "removed",
      "Account removed; recorder stop requested",
    );
    await syncTracked(env);
    return json({ ok: true });
  }
  if (path === "/api/recordings" && request.method === "GET") {
    await ensureHeldTable(env);
    const filters = recordingFilters(new URL(request.url).searchParams);
    const [totalResult, missingDurations, usernamesResult, driveAccountsResult] = await Promise.all([
      env.DB.prepare(
        `SELECT COUNT(*) AS count FROM recordings ${filters.where}`,
      ).bind(...filters.bindings).first(),
      env.DB.prepare(
        "SELECT COUNT(*) AS count FROM recordings WHERE duration_seconds IS NULL OR duration_seconds <= 0",
      ).first(),
      env.DB.prepare(
        `SELECT username FROM (
           SELECT username FROM recordings
           UNION
           SELECT username FROM held_recordings
         ) ORDER BY username COLLATE NOCASE`,
      ).all(),
      env.DB.prepare(
        "SELECT DISTINCT drive_account FROM recordings ORDER BY drive_account COLLATE NOCASE",
      ).all(),
    ]);
    const total = Number(totalResult?.count || 0);
    const pageSize = 15;
    const pages = Math.ceil(total / pageSize);
    const page = Math.min(filters.requestedPage, Math.max(1, pages));
    const rows = await env.DB.prepare(
      `SELECT drive_id, username, room_id, started_at, part_number, filename, drive_url, file_size,
              duration_seconds, created_at, drive_account
       FROM recordings ${filters.where}
       ORDER BY ${filters.sortExpression}
       LIMIT ? OFFSET ?`,
    ).bind(...filters.bindings, pageSize, (page - 1) * pageSize).all();
    return json({
      recordings: rows.results || [],
      total,
      page,
      page_size: pageSize,
      pages,
      usernames: (usernamesResult.results || []).map((row) => row.username),
      drive_accounts: (driveAccountsResult.results || []).map((row) => row.drive_account),
      missing_durations: Number(missingDurations?.count || 0),
    });
  }
  if (path === "/api/recordings/backfill-duration" && request.method === "POST") {
    requireSameOrigin(request);
    await dispatchDriveMaintenance(env, "backfill-durations");
    return json({ ok: true, queued: true }, 202);
  }
  if (path === "/api/recordings/organize" && request.method === "POST") {
    requireSameOrigin(request);
    await dispatchDriveMaintenance(env, "organize");
    return json({ ok: true, queued: true }, 202);
  }
  if (path.startsWith("/api/recordings/") && request.method === "DELETE") {
    requireSameOrigin(request);
    const driveId = decodeURIComponent(path.slice("/api/recordings/".length));
    const recording = await env.DB.prepare(
      "SELECT drive_id FROM recordings WHERE drive_id = ?",
    ).bind(driveId).first();
    if (!recording) throw new HttpError(404, "Recording was not found");
    await dispatchDriveMaintenance(env, "delete", driveId);
    return json({ ok: true, queued: true }, 202);
  }
  if (path === "/api/recordings/transfer-to-github-all" && request.method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    if (body.mode !== "copy" && body.mode !== "move") {
      throw new HttpError(400, "Transfer mode must be copy or move");
    }
    await dispatchDriveMaintenance(env, "drive-to-github-all", null, body.mode);
    return json({ ok: true, queued: true }, 202);
  }
  const transferToGitHub = path.match(
    /^\/api\/recordings\/([A-Za-z0-9_-]{10,200})\/transfer-to-github$/,
  );
  if (transferToGitHub && request.method === "POST") {
    requireSameOrigin(request);
    const body = await readJson(request);
    if (body.mode !== "copy" && body.mode !== "move") {
      throw new HttpError(400, "Transfer mode must be copy or move");
    }
    const recording = await env.DB.prepare(
      "SELECT drive_id FROM recordings WHERE drive_id = ?",
    ).bind(transferToGitHub[1]).first();
    if (!recording) throw new HttpError(404, "Recording was not found");
    await dispatchDriveMaintenance(
      env,
      "drive-to-github",
      transferToGitHub[1],
      body.mode,
    );
    return json({ ok: true, queued: true }, 202);
  }
  if (path === "/api/drive-storage/refresh" && request.method === "POST") {
    requireSameOrigin(request);
    await dispatchDriveMaintenance(env, "storage-usage");
    return json({ ok: true, queued: true }, 202);
  }
  const streamMatch = path.match(/^\/api\/recordings\/([^/]+)\/stream$/);
  if (streamMatch && request.method === "GET") {
    return streamRecording(request, env, streamMatch[1]);
  }
  const liveMatch = path.match(/^\/api\/live\/([^/]+)\/stream$/);
  if (liveMatch && request.method === "GET") {
    return relayLive(request, env, liveMatch[1]);
  }
  if (path === "/api/drive-storage" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT key, value FROM dashboard_settings WHERE key = 'drive_storage' OR substr(key, 1, 14) = 'drive_storage:'",
    ).all();
    const byAccount = new Map();
    for (const row of rows.results || []) {
      const storage = JSON.parse(row.value);
      delete storage.account_email;
      delete storage.account_name;
      storage.account ||= "drive1";
      const previous = byAccount.get(storage.account);
      if (!previous || String(storage.checked_at || storage.updated_at || "") >
          String(previous.checked_at || previous.updated_at || "")) {
        byAccount.set(storage.account, storage);
      }
    }
    const accounts = [...byAccount.values()]
      .sort((left, right) => left.account.localeCompare(right.account));
    return json({ storage: accounts[0] || null, accounts });
  }
  if (path === "/api/activity" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT username, message, created_at FROM activity_logs
       ORDER BY id DESC LIMIT 50`,
    ).all();
    return json({ events: rows.results || [] });
  }
  throw new HttpError(404, "Not found");
}

export async function onRequest({ request, env }) {
  try {
    return await handle(request, env);
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    console.error("LIVEVAULT dashboard request failed", error);
    return json({ error: "Request failed; check the Cloudflare Worker logs" }, 500);
  }
}
