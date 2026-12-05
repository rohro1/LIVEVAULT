const loginPanel = document.querySelector("#login-panel");
const dashboard = document.querySelector("#dashboard");
const notice = document.querySelector("#notice");
const accountsList = document.querySelector("#accounts");
const recordingsBody = document.querySelector("#recordings");
const activityList = document.querySelector("#activity");
const logoutButton = document.querySelector("#logout");
const diagnosticLog = document.querySelector("#diagnostic-log");
const diagnosticConnection = document.querySelector("#diagnostic-connection");
const checkAllButton = document.querySelector("#check-all");
const pauseAllButton = document.querySelector("#pause-all");
const resumeAllButton = document.querySelector("#resume-all");
const backfillDurationsButton = document.querySelector("#backfill-durations");
const organizeRecordingsButton = document.querySelector("#organize-recordings");
const refreshStorageButton = document.querySelector("#refresh-storage");
const driveCopyAllToGitHubButton = document.querySelector("#drive-copy-all-to-github");
const driveMoveAllToGitHubButton = document.querySelector("#drive-move-all-to-github");
const recordingsRefreshButton = document.querySelector("#refresh");
const heldBody = document.querySelector("#held-body");
const heldSummary = document.querySelector("#held-summary");
const heldCount = document.querySelector("#held-count");
const heldPagination = document.querySelector("#held-pagination");
const heldMoveAll = document.querySelector("#held-move-all");
const heldCopyAll = document.querySelector("#held-copy-all");
const heldRefresh = document.querySelector("#held-refresh");
const githubStorageCard = document.querySelector("#github-storage-card");
const githubStorageStatus = document.querySelector("#github-storage-status");
const githubStorageFill = document.querySelector("#github-storage-fill");
const githubStorageUsed = document.querySelector("#github-storage-used");
const githubStorageLargest = document.querySelector("#github-storage-largest");
const githubStorageDetail = document.querySelector("#github-storage-detail");
const recordingFilters = [...document.querySelectorAll("[data-recording-filter]")];
const recordingCount = document.querySelector("#recording-count");
const recordingsPageLabel = document.querySelector("#recordings-page");
const recordingsPagination = document.querySelector("#recordings-pagination");
const recordingFilterAccount = document.querySelector("#recording-filter-account");
const recordingFilterDriveAccount = document.querySelector("#recording-filter-drive-account");
let cachedDiagnostics = null;
let diagnosticsFetchedAt = 0;
let heldItems = [];
let heldStoredCount = 0;
let recordingsRequestId = 0;
let heldRequestId = 0;
let recordingFilterTimer = null;
let recordingPageState = { page: 1, pages: 0, total: 0 };
let heldPageState = { page: 1, pages: 0, total: 0 };
const DIAGNOSTICS_REFRESH_MS = 120_000;
const ACCOUNT_STATUS_STALE_MS = 7 * 60_000;

function showNotice(message, error = false) {
  notice.textContent = message;
  notice.classList.toggle("error", error);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && path !== "/api/login") showLogin();
    throw new Error(result.error || `Request failed (${response.status})`);
  }
  return result;
}

function showLogin() {
  loginPanel.classList.remove("hidden");
  dashboard.classList.add("hidden");
  logoutButton.classList.add("hidden");
}

function showDashboard() {
  loginPanel.classList.add("hidden");
  dashboard.classList.remove("hidden");
  logoutButton.classList.remove("hidden");
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "Unavailable";
  const totalSeconds = Math.round(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainder = totalSeconds % 60;
  return hours
    ? `${hours}h ${minutes}m ${remainder}s`
    : minutes ? `${minutes}m ${remainder}s` : `${remainder}s`;
}

function formatElapsedTime(startedAt, now = Date.now()) {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return "00:00:00";
  const elapsedSeconds = Math.max(0, Math.floor((now - start) / 1000));
  const hours = Math.floor(elapsedSeconds / 3600);
  const minutes = Math.floor((elapsedSeconds % 3600) / 60);
  const seconds = elapsedSeconds % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function updateRecordingElapsed() {
  for (const timer of document.querySelectorAll("[data-recording-start]")) {
    const checkedAt = Date.parse(timer.dataset.recordingCheckedAt);
    if (!Number.isFinite(checkedAt) || Date.now() - checkedAt > ACCOUNT_STATUS_STALE_MS) {
      timer.textContent = "status stale";
      timer.setAttribute("aria-label", "Recording status is stale");
      continue;
    }
    timer.textContent = formatElapsedTime(timer.dataset.recordingStart);
    timer.setAttribute("aria-label", `Recording for ${timer.textContent}`);
  }
}

function renderAccounts(accounts) {
  accountsList.replaceChildren();
  for (const account of accounts) {
    const row = document.createElement("li");
    const details = document.createElement("div");
    const name = document.createElement("a");
    name.href = `https://www.tiktok.com/@${encodeURIComponent(account.username)}`;
    name.target = "_blank";
    name.rel = "noopener noreferrer";
    name.textContent = account.username;
    const status = document.createElement("span");
    status.className = "account-status";
    const online = document.createElement("span");
    const hasChecked = Boolean(account.checked_at);
    const checkedAt = hasChecked ? Date.parse(account.checked_at) : NaN;
    const stale = hasChecked && (!Number.isFinite(checkedAt) ||
      Date.now() - checkedAt > ACCOUNT_STATUS_STALE_MS);
    const statusClass = !account.active || !hasChecked || stale || account.online === null
      ? "unknown"
      : account.online ? "online" : "offline";
    online.className = `status-pill ${statusClass}`;
    online.textContent = !account.active
      ? "Paused"
      : !hasChecked
        ? "Not checked"
        : stale
          ? "Not verified (stale)"
          : account.online === true
            ? "Online"
            : account.online === false
              ? "Offline"
              : "Not verified";
    online.title = !account.active
      ? "Monitoring is paused for this account."
      : !hasChecked
        ? "No status check has completed yet."
        : stale
          ? "The last status check is older than seven minutes; wait for or request a fresh check."
          : account.online === null
            ? "TikTok did not provide enough reliable data to confirm Online or Offline."
            : account.online
              ? "TikTok returned a usable live stream, confirming this account is Online."
              : "TikTok returned an explicit offline status.";
    const recording = document.createElement("span");
    recording.className = `status-pill ${account.recorder_status === "recording" ? "recording" : ""}`;
    recording.textContent = account.recorder_status === "recording"
      ? "LIVE"
      : account.recorder_status === "queued"
        ? "Starting"
        : account.recorder_status === "error"
          ? "Error"
          : account.active ? "Watching" : "Paused";
    if (account.active && account.online === true && !stale &&
        account.recorder_status === "recording" && account.recording_started_at) {
      const elapsed = document.createElement("time");
      elapsed.className = "recording-elapsed";
      elapsed.dateTime = account.recording_started_at;
      elapsed.dataset.recordingStart = account.recording_started_at;
      elapsed.dataset.recordingCheckedAt = account.checked_at;
      elapsed.setAttribute("aria-label", "Recording duration");
      recording.append(" ", elapsed);
    }
    if (account.active && account.online === true && !stale &&
        account.recorder_status === "recording") {
      const destination = document.createElement("span");
      destination.className = "drive-target-pill";

      destination.textContent = account.latest_drive_account
        ? `Last saved: ${account.latest_drive_account}`
        : "Drive upload pending";

      destination.title = account.latest_drive_account
        ? "Most recently verified Google Drive upload destination. The next segment may use another account."
        : "Recording has started. Waiting for the first verified Google Drive upload.";

      status.append(destination);
    }

    status.append(online, recording);
    if (account.checked_at) {
      const checked = document.createElement("small");
      checked.className = "checked-at";
      checked.textContent = `Checked ${new Date(account.checked_at).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
      })} ET${stale ? " (stale)" : ""}`;
      status.append(checked);
    }
    details.append(name, status);

    const lastActive = document.createElement("div");
    lastActive.className = "account-last-active";
    if (account.last_online_at) {
      const lastActiveTime = document.createElement("time");
      lastActiveTime.dateTime = account.last_online_at;
      lastActiveTime.textContent = new Date(account.last_online_at).toLocaleString([], {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
        timeZoneName: "short",
      });
      lastActive.append(lastActiveTime);
    } else {
      lastActive.textContent = "Not confirmed online yet";
    }

    const actions = document.createElement("div");
    actions.className = "row-actions";
    const toggle = document.createElement("button");
    toggle.className = "secondary";
    toggle.type = "button";
    toggle.textContent = account.active ? "Pause" : "Resume";
    toggle.dataset.action = "toggle";
    toggle.dataset.username = account.username;
    toggle.dataset.active = String(!account.active);
    const remove = document.createElement("button");
    remove.className = "danger";
    remove.type = "button";
    remove.textContent = "Remove";
    remove.dataset.action = "remove";
    remove.dataset.username = account.username;
    const check = document.createElement("button");
    check.className = "secondary";
    check.type = "button";
    check.textContent = "Check now";
    check.dataset.action = "check";
    check.dataset.username = account.username;
    check.disabled = !account.active;
    actions.append(check, toggle, remove);
    row.append(details, lastActive, actions);
    accountsList.append(row);
  }
}

function renderActivity(events) {
  activityList.replaceChildren();
  if (!events.length) {
    const empty = document.createElement("li");
    empty.className = "empty-state";
    empty.textContent = "No activity yet. Status updates will appear after the monitor runs.";
    activityList.append(empty);
    return;
  }
  for (const event of events) {
    const row = document.createElement("li");
    const message = document.createElement("span");
    message.textContent = event.username
      ? `${event.username}: ${event.message}`
      : event.message;
    const time = document.createElement("time");
    time.dateTime = event.created_at;
    time.textContent = new Date(event.created_at).toLocaleString([], {
      hour: "numeric",
      minute: "2-digit",
      month: "short",
      day: "numeric",
      timeZone: "America/New_York",
    });
    row.append(message, time);
    activityList.append(row);
  }
}

function formatUploadedTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString([], {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "America/New_York",
  });
}

function recordingFilterParams(page) {
  const params = new URLSearchParams({
    page: String(page),
    sort: recordingFilters.find((filter) => filter.name === "sort").value,
  });
  for (const filter of recordingFilters) {
    if (filter.name === "sort") continue;
    const value = filter.value.trim();
    if (value) params.set(filter.name, value);
  }
  return params;
}

function recordingUrl() {
  return `/api/recordings?${recordingFilterParams(recordingPageState.page)}`;
}

function heldUrl() {
  return `/api/held?${recordingFilterParams(heldPageState.page)}`;
}

function renderRecordings(data) {
  recordingsBody.replaceChildren();
  recordingPageState = {
    page: data.page,
    pages: data.pages,
    total: data.total,
  };
  const selectedAccount = recordingFilterAccount.value;
  const selectedDriveAccount = recordingFilterDriveAccount.value;
  recordingFilterAccount.replaceChildren(new Option("All accounts", ""));
  for (const username of data.usernames) {
    recordingFilterAccount.add(new Option(username, username));
  }
  recordingFilterAccount.value = data.usernames.includes(selectedAccount) ? selectedAccount : "";
  updatePlayerAccounts(data.usernames);
  recordingFilterDriveAccount.replaceChildren(new Option("All Drives", ""));
  for (const account of data.drive_accounts || []) {
    recordingFilterDriveAccount.add(new Option(account, account));
  }
  recordingFilterDriveAccount.value = (data.drive_accounts || []).includes(selectedDriveAccount)
    ? selectedDriveAccount
    : "";

  if (!data.recordings.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 9;
    cell.className = "empty-state";
    cell.textContent = data.total
      ? "No recordings match these filters."
      : "No verified recordings yet.";
    row.append(cell);
    recordingsBody.append(row);
  }
  for (const recording of data.recordings) {
    const row = document.createElement("tr");
    const started = recording.started_at;
    const formatted = started.length === 15
      ? `${started.slice(0, 4)}-${started.slice(4, 6)}-${started.slice(6, 8)} ${started.slice(9, 11)}:${started.slice(11, 13)}:${started.slice(13, 15)}`
      : started;
    for (const value of [recording.username, formatted, formatUploadedTime(recording.created_at)]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    const partCell = document.createElement("td");
    const playButton = document.createElement("button");
    playButton.type = "button";
    playButton.className = "link-button";
    playButton.dataset.action = "play-recording";
    playButton.dataset.driveId = recording.drive_id;
    playButton.dataset.filename = recording.filename;
    playButton.dataset.meta = `@${recording.username} · started ${formatted} ET · ${formatDuration(recording.duration_seconds)}`;
    playButton.title = "Play this recording here";
    playButton.textContent = `▶ part${String(recording.part_number).padStart(3, "0")}`;
    partCell.append(playButton);
    row.append(partCell);
    const sizeCell = document.createElement("td");
    sizeCell.textContent = formatBytes(recording.file_size);
    row.append(sizeCell);
    const linkCell = document.createElement("td");
    const link = document.createElement("a");
    link.href = recording.drive_url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open";
    linkCell.append(link);
    row.append(linkCell);
    const durationCell = document.createElement("td");
    durationCell.textContent = formatDuration(recording.duration_seconds);
    if (durationCell.textContent === "Unavailable") {
      durationCell.title = "Use Fetch missing durations to recover it from Google Drive.";
    }
    row.append(durationCell);
    const driveAccountCell = document.createElement("td");
    driveAccountCell.textContent = recording.drive_account || "drive1";
    row.append(driveAccountCell);
    const actionsCell = document.createElement("td");
    const actions = document.createElement("div");
    actions.className = "row-actions";
    for (const [action, label, style] of [
      ["copy-recording-to-github", "Copy to GitHub", "secondary"],
      ["move-recording-to-github", "Move to GitHub", "secondary"],
    ]) {
      const transfer = document.createElement("button");
      transfer.className = style;
      transfer.type = "button";
      transfer.textContent = label;
      transfer.dataset.action = action;
      transfer.dataset.driveId = recording.drive_id;
      transfer.dataset.filename = recording.filename;
      actions.append(transfer);
    }
    const remove = document.createElement("button");
    remove.className = "danger";
    remove.type = "button";
    remove.textContent = "Delete";
    remove.dataset.action = "delete-recording";
    remove.dataset.driveId = recording.drive_id;
    remove.dataset.filename = recording.filename;
    actions.append(remove);
    actionsCell.append(actions);
    row.append(actionsCell);
    recordingsBody.append(row);
  }
  const firstItem = data.total ? (data.page - 1) * data.page_size + 1 : 0;
  const lastItem = Math.min(data.page * data.page_size, data.total);
  recordingCount.textContent = data.total
    ? `Showing ${firstItem}–${lastItem} of ${data.total}`
    : "0 recordings";
  recordingsPageLabel.textContent = `Page ${data.page} of ${Math.max(1, data.pages)}`;
  for (const button of recordingsPagination.querySelectorAll("button[data-page-action]")) {
    button.disabled = button.dataset.pageAction === "first" ||
      button.dataset.pageAction === "previous"
      ? data.page <= 1
      : data.page >= data.pages;
  }
  backfillDurationsButton.classList.toggle("hidden", data.missing_durations === 0);
  backfillDurationsButton.disabled = data.missing_durations === 0;
  backfillDurationsButton.textContent =
    `Fetch ${data.missing_durations} missing duration(s)`;
}

function diagnosticLine(container, message, state = "ok", url = "") {
  const line = document.createElement("div");
  line.className = state;
  if (url) {
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = message;
    line.append(link);
  } else {
    line.textContent = message;
  }
  container.append(line);
}

function renderDiagnostics(data, events) {
  diagnosticLog.replaceChildren();
  const timestamp = new Date(data.generated_at).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  diagnosticLine(diagnosticLog, `[${timestamp}] Diagnostics refreshed`);
  diagnosticLine(diagnosticLog, `[${timestamp}] Cloudflare Pages Function: responding`, "ok");
  let monitorOverdue = false;
  let recentWorkflowFailure = false;

  if (data.d1.status === "ok") {
    diagnosticLine(
      diagnosticLog,
      `[${timestamp}] D1: connected; ${data.d1.accounts} accounts; ${data.d1.recordings} verified recordings`,
    );
    if (data.d1.last_account_check) {
      const ageMinutes = Math.max(
        0,
        Math.floor((Date.now() - new Date(data.d1.last_account_check).getTime()) / 60_000),
      );
      diagnosticLine(
        diagnosticLog,
        `[${timestamp}] Last account status update: ${ageMinutes} minute(s) ago`,
        ageMinutes > 10 ? "warn" : "ok",
      );
    } else {
      diagnosticLine(diagnosticLog, `[${timestamp}] No account status check has reached D1 yet`, "warn");
    }
  } else {
    diagnosticLine(
      diagnosticLog,
      `[${timestamp}] D1 error: ${data.d1.message || "database unavailable"}`,
      "error",
    );
  }

  const integrations = [
    ["GitHub PAT", data.integrations.github_pat],
    ["GitHub repository", data.integrations.github_repository],
    ["Dashboard ingest token", data.integrations.dashboard_ingest_token],
    ["Host key secret", data.integrations.host_key_secret],
  ];
  for (const [name, configured] of integrations) {
    diagnosticLine(
      diagnosticLog,
      `[${timestamp}] ${name}: ${configured ? "configured" : "MISSING"}`,
      configured ? "ok" : "error",
    );
  }
  if (data.tracking_sync.status === "synced") {
    diagnosticLine(
      diagnosticLog,
      `[${timestamp}] Tracked accounts: dashboard and GitHub agree (${data.tracking_sync.dashboard_accounts})`,
    );
  } else {
    diagnosticLine(
      diagnosticLog,
      `[${timestamp}] Tracked account sync: ${data.tracking_sync.message ||
        `mismatch (dashboard ${data.tracking_sync.dashboard_accounts}; GitHub ${data.tracking_sync.github_accounts})`}`,
      data.tracking_sync.status === "not_checked" ? "warn" : "error",
    );
  }
  const verifiedUploads = data.d1.status === "ok" ? data.d1.recordings : 0;
  diagnosticLine(
    diagnosticLog,
    `[${timestamp}] Google Drive OAuth: stored in GitHub Actions and not inspectable here; ${verifiedUploads} verified upload(s) recorded`,
    verifiedUploads ? "ok" : "warn",
  );

  for (const [name, workflow] of Object.entries(data.workflows)) {
    if (workflow.status !== "ok") {
      diagnosticLine(
        diagnosticLog,
        `[${timestamp}] ${name} workflow status unavailable: ${workflow.message || "GitHub credentials missing"}; grant Actions: read to GITHUB_PAT to inspect runs`,
        "warn",
      );
      continue;
    }
    if (!workflow.runs.length) {
      diagnosticLine(diagnosticLog, `[${timestamp}] ${name} workflow: no runs found`, "warn");
      continue;
    }
    for (const run of workflow.runs) {
      const outcome = run.status === "completed" ? run.conclusion || "unknown" : run.status;
      const state = outcome === "success" || outcome === "in_progress" || outcome === "queued"
        ? "ok"
        : "error";
      const runTime = Date.parse(run.updated_at || run.created_at);
      if (state === "error" && Date.now() - runTime <= 24 * 60 * 60_000) {
        recentWorkflowFailure = true;
      }
      diagnosticLine(
        diagnosticLog,
        `[${new Date(run.updated_at || run.created_at).toLocaleTimeString()}] GitHub ${name}: ${outcome}`,
        state,
        run.url,
      );
    }
    if (name === "monitor") {
      const recentRuns = workflow.runs
        .map((run) => Date.parse(run.created_at))
        .filter((runTime) => Number.isFinite(runTime) && Date.now() - runTime <= 24 * 60 * 60_000)
        .sort((left, right) => left - right);
      const lastRun = recentRuns.at(-1);
      const ageMinutes = lastRun === undefined
        ? null
        : Math.max(0, Math.floor((Date.now() - lastRun) / 60_000));
      if (ageMinutes === null) {
        monitorOverdue = true;
        diagnosticLine(
          diagnosticLog,
          `[${timestamp}] WARNING: no monitor workflow run was found in the last 24 hours`,
          "error",
        );
      } else if (ageMinutes > 7) {
        monitorOverdue = ageMinutes > 12;
        diagnosticLine(
          diagnosticLog,
          `[${timestamp}] WARNING: latest monitor run was ${ageMinutes} minute(s) ago; expected about every 5 minutes`,
          ageMinutes > 12 ? "error" : "warn",
        );
      }
      const largestGapMinutes = recentRuns.slice(1).reduce(
        (largest, runTime, index) =>
          Math.max(largest, (runTime - recentRuns[index]) / 60_000),
        0,
      );
      if (largestGapMinutes > 10) {
        diagnosticLine(
          diagnosticLog,
          `[${timestamp}] WARNING: a recent gap between monitor runs was ${Math.round(largestGapMinutes)} minutes`,
          largestGapMinutes > 20 ? "error" : "warn",
        );
        if (largestGapMinutes > 20) monitorOverdue = true;
      }
    }
  }

  const rateLimits = Object.values(data.workflows)
    .map((workflow) => workflow.rate_limit)
    .filter((rate) => rate && Number.isFinite(rate.remaining) && Number.isFinite(rate.limit));
  if (rateLimits.length) {
    const rate = rateLimits.reduce((lowest, current) =>
      current.remaining < lowest.remaining ? current : lowest
    );
    const percent = Math.floor((rate.remaining / rate.limit) * 100);
    diagnosticLine(
      diagnosticLog,
      `[${timestamp}] GitHub API core rate limit: ${rate.remaining}/${rate.limit} remaining (${percent}%)`,
      percent <= 10 ? "error" : percent <= 20 ? "warn" : "ok",
    );
    if (Number.isFinite(rate.reset_at)) {
      const resetTime = new Date(rate.reset_at * 1000).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      });
      diagnosticLine(diagnosticLog, `[${timestamp}] GitHub API rate limit resets at ${resetTime}`);
    }
    if (percent <= 20) {
      diagnosticLine(
        diagnosticLog,
        `[${timestamp}] Reduce manual checks while the GitHub API limit recovers.`,
        "warn",
      );
    }
  }

  for (const event of events.slice(0, 20)) {
    const time = new Date(event.created_at).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit",
    });
    diagnosticLine(
      diagnosticLog,
      `[${time}] ${event.username ? `${event.username}: ` : ""}${event.message}`,
      /failed|error|offline/i.test(event.message) ? "warn" : "ok",
    );
  }
  diagnosticLog.scrollTop = 0;
  const failed = data.d1.status !== "ok" ||
    Object.values(data.integrations).some((configured) => configured === false) ||
    data.tracking_sync.status === "mismatch" ||
    data.tracking_sync.status === "error" ||
    Object.values(data.workflows).some((workflow) => workflow.status !== "ok") ||
    recentWorkflowFailure ||
    monitorOverdue ||
    (data.d1.last_account_check &&
      Date.now() - new Date(data.d1.last_account_check).getTime() > 12 * 60_000);
  diagnosticConnection.textContent = failed ? "Issues detected" : "Connected";
  diagnosticConnection.className = `diagnostic-state ${failed ? "error" : "online"}`;
}

// LIVEVAULT storage panel
const STORAGE_WARN_PERCENT = 70;
const STORAGE_DANGER_PERCENT = 90;
const STORAGE_RANK = { unknown: 0, ok: 1, warn: 2, danger: 3 };
const STORAGE_TEXT = { unknown: "No data", ok: "Healthy", warn: "Filling up", danger: "Almost full" };

function formatStorageBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value.toFixed(unit > 2 ? 2 : unit ? 1 : 0)} ${units[unit]}`;
}

function storageLevel(account) {
  const usage = Number(account.usage_bytes);
  if (account.usage_bytes === null || account.usage_bytes === undefined || !Number.isFinite(usage)) return "unknown";
  const limit = Number(account.limit_bytes);
  if (!(limit > 0)) return "ok";
  const pct = (usage / limit) * 100;
  return pct >= STORAGE_DANGER_PERCENT ? "danger" : pct >= STORAGE_WARN_PERCENT ? "warn" : "ok";
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderStorage(response) {
  const panel = document.querySelector("#storage-panel");
  const container = document.querySelector("#drive-storage-accounts");
  const badge = document.querySelector("#storage-level-badge");
  if (!panel || !container) return;
  const accounts = response && response.accounts && response.accounts.length
    ? response.accounts
    : response && response.storage ? [response.storage] : [];
  container.replaceChildren();

  if (!accounts.length) {
    panel.dataset.level = "unknown";
    badge.textContent = "No data";
    container.append(el("p", "empty-state", "No storage report yet. Press Refresh storage."));
    return;
  }

  let worst = "unknown";
  let limitedUsed = 0, limitedFree = 0, limitedCount = 0;
  for (const account of accounts) {
    const level = storageLevel(account);
    if (STORAGE_RANK[level] > STORAGE_RANK[worst]) worst = level;
    const usage = Number(account.usage_bytes);
    const limit = Number(account.limit_bytes);
    const hasLimit = limit > 0 && Number.isFinite(usage);

    const card = el("article", "storage-card");
    card.dataset.level = level;
    const head = el("div", "storage-card-head");
    head.append(el("span", "storage-drive-dot"));
    const title = el("div", "storage-card-title");
    title.append(el("strong", "", account.account || "drive1"));
    head.append(title);
    head.append(el("span", "storage-badge", hasLimit || level === "unknown" ? STORAGE_TEXT[level] : "Unlimited"));
    card.append(head);

    if (account.status === "error") {
      card.append(el("p", "storage-card-error", `Unable to refresh: ${account.error || "unknown error"}`));
    }
    if (level !== "unknown") {
      const track = el("div", "storage-track");
      const fill = el("div", "storage-fill");
      const pct = hasLimit ? Math.min(100, (usage / limit) * 100) : 4;
      fill.style.width = `${usage > 0 ? Math.max(pct, 1) : 0}%`;
      track.append(fill);
      card.append(track);
      const stats = el("div", "storage-stats");
      stats.append(el("span", "", hasLimit
        ? `${formatStorageBytes(usage)} of ${formatStorageBytes(limit)} used · ${formatStorageBytes(Math.max(0, limit - usage))} free`
        : `${formatStorageBytes(usage)} used · no storage limit reported`));
      if (hasLimit) stats.append(el("span", "storage-percent", `${pct.toFixed(1)}% used`));
      card.append(stats);
      if (hasLimit) { limitedUsed += usage; limitedFree += Math.max(0, limit - usage); limitedCount += 1; }
    } else if (account.status !== "error") {
      card.append(el("p", "storage-updated", "Storage usage has not been reported yet."));
    }
    const when = new Date(account.updated_at || account.checked_at || "");
    if (Number.isFinite(when.getTime())) {
      card.append(el("p", "storage-updated", `Updated ${when.toLocaleString([], {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
        timeZone: "America/New_York", timeZoneName: "short" })}`));
    }
    container.append(card);
  }
  if (limitedCount > 1) {
    container.prepend(el("p", "storage-total",
      `Combined: ${formatStorageBytes(limitedUsed)} used · ${formatStorageBytes(limitedFree)} free across ${limitedCount} limited Drives.`));
  }
  panel.dataset.level = worst;
  badge.textContent = STORAGE_TEXT[worst];
}

function formatHeldStamp(stamp) {
  return typeof stamp === "string" && stamp.length === 15
    ? `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)} ${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}`
    : String(stamp || "");
}

function renderHeld(data) {
  const held = Array.isArray(data.held) ? data.held : [];
  heldItems = held;
  heldPageState = {
    page: data.page,
    pages: data.pages,
    total: data.total,
  };
  const storage = data.storage || {};
  heldStoredCount = Number(storage.item_count) || 0;
  const totalBytes = Number(storage.used_bytes) || 0;
  const largestBytes = Number(storage.largest_file_bytes) || 0;
  const perFileLimit = Number(storage.max_asset_bytes) || 0;
  const percent = perFileLimit > 0
    ? Math.min(100, (largestBytes / perFileLimit) * 100)
    : 0;

  heldBody.replaceChildren();
  heldSummary.textContent = data.total
    ? `${data.total} GitHub-only video(s) match the current filters. Drive-matched videos are counted in the transfer plan; storage totals and bulk copy/move actions cover the entire GitHub library.`
    : Number(storage.item_count)
      ? `No GitHub-only videos match these filters; ${storage.item_count} GitHub video(s) are stored. Drive-matched videos count in the transfer plan; bulk copy/move actions cover the entire library.`
      : "No videos are currently stored in GitHub.";
  heldCopyAll.disabled = heldStoredCount === 0;
  heldMoveAll.disabled = heldStoredCount === 0;

  githubStorageCard.dataset.status = storage.status || "unknown";
  githubStorageStatus.textContent = {
    connected: "Connected",
    error: "Unavailable",
    not_configured: "Not configured",
  }[storage.status] || "Unknown";
  githubStorageUsed.textContent =
    `Library total (tracked use, not a quota): ${formatBytes(totalBytes)} across ${Number(storage.item_count) || 0} file(s)`;
  const perFileLimitLabel = `${(perFileLimit / (1024 ** 3)).toFixed(1)} GiB`;
  githubStorageLargest.textContent = largestBytes
    ? `Largest file: ${formatBytes(largestBytes)} · max upload: ${perFileLimitLabel} per file`
    : `Maximum upload size: ${perFileLimitLabel} per file`;
  githubStorageFill.style.width = `${percent.toFixed(1)}%`;
  const track = githubStorageFill.parentElement;
  track.setAttribute("aria-valuenow", String(Math.round(percent)));
  githubStorageDetail.textContent = [
    storage.message,
    "The 2 GiB limit is per individual file, not a 2 GiB cap on all recordings. GitHub's API does not provide a total release-storage quota or remaining-space figure.",
  ].filter(Boolean).join(" ");

  if (!held.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 9;
    cell.className = "empty-state";
    cell.textContent = data.total
      ? "No GitHub videos match these filters on this page."
      : "No GitHub-stored videos.";
    row.append(cell);
    heldBody.append(row);
  }

  for (const item of held) {
    const row = document.createElement("tr");
    row.title = item.reason || "";
    const part = `part${String(item.part_number).padStart(3, "0")}`;
    for (const value of [
      item.username,
      formatHeldStamp(item.started_at),
      formatUploadedTime(item.created_at),
      part,
      formatBytes(Number(item.file_size)),
      item.filename,
      formatDuration(Number(item.duration_seconds)),
      item.reason || "GitHub",
    ]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }

    const actionsCell = document.createElement("td");
    const actions = document.createElement("div");
    actions.className = "row-actions";
    for (const [action, label, style] of [
      ["play-held", "Play", "secondary"],
      ["copy-held-to-drive", "Copy to Drive", "secondary"],
      ["move-held-to-drive", "Move to Drive", "secondary"],
      ["delete-held", "Delete", "danger"],
    ]) {
      const button = document.createElement("button");
      button.className = style;
      button.type = "button";
      button.textContent = label;
      button.dataset.action = action;
      button.dataset.id = item.id;
      actions.append(button);
    }
    actionsCell.append(actions);
    row.append(actionsCell);
    heldBody.append(row);
  }

  const firstItem = data.total ? (data.page - 1) * data.page_size + 1 : 0;
  const lastItem = Math.min(data.page * data.page_size, data.total);
  heldCount.textContent = data.total
    ? `Showing ${firstItem}–${lastItem} of ${data.total}`
    : "0 GitHub recordings";
  heldPagination.querySelector("#held-page").textContent =
    `Page ${data.page} of ${Math.max(1, data.pages)}`;
  for (const button of heldPagination.querySelectorAll("button[data-page-action]")) {
    button.disabled = button.dataset.pageAction === "first" ||
      button.dataset.pageAction === "previous"
      ? data.page <= 1
      : data.page >= data.pages;
  }
}

async function fetchRecordingPage() {
  const requestId = ++recordingsRequestId;
  const data = await api(recordingUrl());
  if (requestId === recordingsRequestId) renderRecordings(data);
}

async function fetchHeldPage() {
  const requestId = ++heldRequestId;
  const data = await api(heldUrl());
  if (requestId === heldRequestId) renderHeld(data);
}

async function refreshRecordingPage() {
  try {
    await Promise.all([fetchRecordingPage(), fetchHeldPage()]);
    if (notice.classList.contains("error")) showNotice("");
  } catch (error) {
    showNotice(error.message, true);
  }
}

function formatGB(bytes) {
  return (bytes / (1024 ** 3)).toFixed(2);
}

function renderStorageLegacy(storageResponse) {
  const container = document.querySelector("#drive-storage-accounts");
  if (!container) return;
  const accounts = storageResponse.accounts?.length
    ? storageResponse.accounts
    : storageResponse.storage ? [storageResponse.storage] : [];
  container.replaceChildren();
  if (!accounts.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "Storage usage has not been reported yet.";
    container.append(empty);
    return;
  }

  let limitedUsed = 0;
  let limitedFree = 0;
  let limitedCount = 0;
  for (const account of accounts) {
    const card = document.createElement("article");
    card.className = "drive-storage-card";
    const heading = document.createElement("h3");
    heading.textContent = account.account || "drive1";
    card.append(heading);
    if (account.status === "error") {
      const error = document.createElement("p");
      error.className = "drive-storage-error";
      error.textContent = `Unable to refresh: ${account.error}`;
      card.append(error);
    }

    if (Number.isFinite(account.usage_bytes)) {
      const label = document.createElement("p");
      const updated = account.updated_at
        ? new Date(account.updated_at).toLocaleString([], {
          hour: "numeric", minute: "2-digit", month: "short", day: "numeric",
        })
        : "unknown";
      if (Number.isFinite(account.limit_bytes) && account.limit_bytes > 0) {
        const used = account.usage_bytes;
        const limit = account.limit_bytes;
        const pct = Math.min(100, (used / limit) * 100);
        const track = document.createElement("div");
        track.className = "drive-storage-track";
        const fill = document.createElement("div");
        fill.className = "drive-storage-fill";
        fill.style.width = `${pct.toFixed(1)}%`;
        fill.classList.toggle("warn", pct >= 80 && pct < 95);
        fill.classList.toggle("danger", pct >= 95);
        track.append(fill);
        card.append(track);
        label.textContent = `${formatGB(used)} GB of ${formatGB(limit)} GB used (${pct.toFixed(1)}%) — updated ${updated}`;
        limitedUsed += used;
        limitedFree += Math.max(0, limit - used);
        limitedCount += 1;
      } else {
        label.textContent = `${formatGB(account.usage_bytes)} GB used (no storage limit reported) — updated ${updated}`;
      }
      card.append(label);
    } else if (account.status !== "error") {
      const unavailable = document.createElement("p");
      unavailable.textContent = "Storage usage has not been reported yet.";
      card.append(unavailable);
    }
    container.append(card);
  }

  if (limitedCount > 1) {
    const combined = document.createElement("p");
    combined.className = "drive-storage-total";
    combined.textContent = `Combined quota-based storage: ${formatGB(limitedUsed)} GB used; ${formatGB(limitedFree)} GB free across ${limitedCount} limited account(s). Accounts with unlimited storage are excluded.`;
    container.prepend(combined);
  }
}

async function loadDashboard(quiet = false) {
  const shouldRefreshDiagnostics = !cachedDiagnostics ||
    Date.now() - diagnosticsFetchedAt >= DIAGNOSTICS_REFRESH_MS;
  const [accounts, , , activity, diagnostics, storage] = await Promise.all([
    api("/api/accounts"),
    fetchRecordingPage(),
    fetchHeldPage(),
    api("/api/activity"),
    shouldRefreshDiagnostics
      ? api("/api/diagnostics")
      : Promise.resolve(cachedDiagnostics),
    api("/api/drive-storage"),
  ]);
  renderAccounts(accounts.accounts);
  renderActivity(activity.events);
  cachedDiagnostics = diagnostics;
  if (shouldRefreshDiagnostics) diagnosticsFetchedAt = Date.now();
  renderDiagnostics(cachedDiagnostics.diagnostics, activity.events);
  renderStorage(storage);
  showDashboard();
  if (!quiet) showNotice("");
}

for (const filter of recordingFilters) {
  const eventName = filter.type === "search" || filter.type === "number" ? "input" : "change";
  filter.addEventListener(eventName, () => {
    recordingPageState.page = 1;
    heldPageState.page = 1;
    window.dispatchEvent(new CustomEvent("lv:recording-filters", {
      detail: {
        source: "drive",
        debounce: eventName === "input",
        values: Object.fromEntries(recordingFilters.filter((item) => item.name !== "drive_account")
          .map((item) => [item.name, item.value])),
      },
    }));
    if (eventName === "input") {
      clearTimeout(recordingFilterTimer);
      recordingFilterTimer = setTimeout(refreshRecordingPage, 250);
    } else {
      refreshRecordingPage();
    }
  });
}

document.querySelector("#clear-recording-filters").addEventListener("click", () => {
  for (const filter of recordingFilters) {
    filter.value = filter.name === "sort" ? "uploaded_desc" : "";
  }
  recordingPageState.page = 1;
  heldPageState.page = 1;
  window.dispatchEvent(new CustomEvent("lv:recording-filters", {
    detail: {
      source: "drive",
      debounce: false,
      values: Object.fromEntries(recordingFilters.filter((item) => item.name !== "drive_account")
        .map((item) => [item.name, item.value])),
    },
  }));
  refreshRecordingPage();
});

let sharedFilterTimer = null;
window.addEventListener("lv:recording-filters", (event) => {
  if (event.detail.source === "drive") return;
  for (const filter of recordingFilters) {
    if (filter.name !== "drive_account" && Object.hasOwn(event.detail.values, filter.name)) {
      filter.value = event.detail.values[filter.name];
    }
  }
  recordingPageState.page = 1;
  heldPageState.page = 1;
  if (event.detail.debounce) {
    clearTimeout(sharedFilterTimer);
    sharedFilterTimer = setTimeout(refreshRecordingPage, 250);
  } else refreshRecordingPage();
});

recordingsPagination.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-page-action]");
  if (!button || button.disabled) return;
  const lastPage = Math.max(1, recordingPageState.pages);
  const pageByAction = {
    first: 1,
    previous: recordingPageState.page - 1,
    next: recordingPageState.page + 1,
    last: lastPage,
  };
  recordingPageState.page = pageByAction[button.dataset.pageAction];
  refreshRecordingPage();
});

heldPagination.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-page-action]");
  if (!button || button.disabled) return;
  const lastPage = Math.max(1, heldPageState.pages);
  const pageByAction = {
    first: 1,
    previous: heldPageState.page - 1,
    next: heldPageState.page + 1,
    last: lastPage,
  };
  heldPageState.page = pageByAction[button.dataset.pageAction];
  refreshRecordingPage();
});

document.querySelector("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const password = new FormData(form).get("password");
  try {
    await api("/api/login", { method: "POST", body: JSON.stringify({ password }) });
    form.reset();
    await loadDashboard();
  } catch (error) {
    showNotice(error.message, true);
  }
});

document.querySelector("#add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const username = new FormData(form).get("username");
  try {
    const result = await api("/api/accounts", {
      method: "POST",
      body: JSON.stringify({ username }),
    });
    form.reset();
    await loadDashboard();
    showNotice(result.check_queued
      ? "Account added; an immediate status check is queued."
      : "Account is already being watched.");
  } catch (error) {
    try {
      await loadDashboard(true);
    } catch (refreshError) {
      showNotice(`${error.message}; dashboard refresh failed: ${refreshError.message}`, true);
      return;
    }
    showNotice(error.message, true);
  }
});

accountsList.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  try {
    if (button.dataset.action === "check") {
      await api("/api/monitor", {
        method: "POST",
        body: JSON.stringify({ username: button.dataset.username }),
      });
      await loadDashboard(true);
      showNotice(`Status check queued for ${button.dataset.username}.`);
    } else if (button.dataset.action === "toggle") {
      await api(`/api/accounts/${encodeURIComponent(button.dataset.username)}`, {
        method: "PATCH",
        body: JSON.stringify({ active: button.dataset.active === "true" }),
      });
    } else {
      if (!window.confirm(`Remove @${button.dataset.username} from LIVEVAULT? This stops monitoring. Existing Drive recordings are kept.`)) {
        return;
      }
      await api(`/api/accounts/${encodeURIComponent(button.dataset.username)}`, {
        method: "DELETE",
      });
    }
    await loadDashboard();
    showNotice(button.dataset.action === "remove"
      ? "Account removed; any active recorder will stop shortly and upload its captured part. Existing Drive recordings are kept."
      : "Account list updated.");
  } catch (error) {
    showNotice(error.message, true);
  }
});

checkAllButton.addEventListener("click", async () => {
  checkAllButton.disabled = true;
  try {
    await api("/api/monitor", {
      method: "POST",
      body: JSON.stringify({}),
    });
    await loadDashboard(true);
    showNotice("Status check queued for all active accounts. Manual checks are limited to one per minute.");
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    checkAllButton.disabled = false;
  }
});

async function setAllAccountsActive(active, button) {
  pauseAllButton.disabled = true;
  resumeAllButton.disabled = true;
  button.disabled = true;
  try {
    const result = await api("/api/accounts/bulk", {
      method: "POST",
      body: JSON.stringify({ active }),
    });
    await loadDashboard(true);
    if (!active) {
      showNotice(`Monitoring paused for ${result.changed} account(s).`);
    } else if (!result.changed) {
      showNotice("All accounts are already active.");
    } else if (result.check_queued) {
      showNotice(`Monitoring resumed for ${result.changed} account(s); an immediate status check is queued.`);
    } else {
      showNotice(`Monitoring resumed for ${result.changed} account(s). ${result.check_message || "Status checks will run on the next scheduled monitor."}`);
    }
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    pauseAllButton.disabled = false;
    resumeAllButton.disabled = false;
  }
}

pauseAllButton.addEventListener("click", () => setAllAccountsActive(false, pauseAllButton));
resumeAllButton.addEventListener("click", () => setAllAccountsActive(true, resumeAllButton));

recordingsRefreshButton.addEventListener("click", async () => {
  try {
    await loadDashboard();
  } catch (error) {
    showNotice(error.message, true);
  }
});

backfillDurationsButton.addEventListener("click", async () => {
  backfillDurationsButton.disabled = true;
  try {
    await api("/api/recordings/backfill-duration", { method: "POST", body: "{}" });
    showNotice(
      "Duration lookup queued. Drive metadata and, if needed, the video itself will be checked; the table refreshes automatically.",
    );
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    backfillDurationsButton.disabled = false;
  }
});

refreshStorageButton.addEventListener("click", async () => {
  refreshStorageButton.disabled = true;
  refreshStorageButton.textContent = "Queueing...";

  try {
    await api("/api/drive-storage/refresh", {
      method: "POST",
      body: "{}",
    });

    showNotice(
      "Storage refresh queued. Google Drive usage will update when the workflow completes.",
    );
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    refreshStorageButton.disabled = false;
    refreshStorageButton.textContent = "Refresh storage";
  }
});

for (const [button, mode] of [
  [driveCopyAllToGitHubButton, "copy"],
  [driveMoveAllToGitHubButton, "move"],
]) {
  button.addEventListener("click", async () => {
    const isMove = mode === "move";
    const prompt = isMove
      ? "Move all matching recordings found inside the LIVEVAULT folders on configured Drive accounts to GitHub? Each Drive file is deleted only after a matching, verified GitHub copy exists. Files that fail or exceed GitHub's per-file limit stay in Drive. For gradual migration, use the drive-to-github-batch workflow action."
      : "Copy all matching recordings found inside the LIVEVAULT folders on configured Drive accounts to GitHub? Drive is scanned directly, not the dashboard's recording list. This can use substantial transfer time and GitHub storage. Drive originals will remain. For gradual migration, use the drive-to-github-batch workflow action.";
    if (!window.confirm(prompt)) return;

    driveCopyAllToGitHubButton.disabled = true;
    driveMoveAllToGitHubButton.disabled = true;
    try {
      await api("/api/recordings/transfer-to-github-all", {
        method: "POST",
        body: JSON.stringify({ mode }),
      });
      showNotice(
        `${isMove ? "Move" : "Copy"} of Drive recordings to GitHub queued. ` +
        "The Drive-admin workflow logs per-file results; failed files remain in Drive.",
      );
    } catch (error) {
      showNotice(error.message, true);
    } finally {
      driveCopyAllToGitHubButton.disabled = false;
      driveMoveAllToGitHubButton.disabled = false;
    }
  });
}

organizeRecordingsButton.addEventListener("click", async () => {
  organizeRecordingsButton.disabled = true;
  try {
    await api("/api/recordings/organize", { method: "POST", body: "{}" });
    showNotice(
      "Drive organization queued. Known recordings will be moved into LIVEVAULT / username / date folders; new uploads use that layout automatically.",
    );
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    organizeRecordingsButton.disabled = false;
  }
});

async function transferHeldToDrive(id, mode) {
  await api(`/api/held/${encodeURIComponent(id)}/${mode}`, {
    method: "POST",
    body: "{}",
  });
  showNotice(
    mode === "copy"
      ? "Copy to Drive queued. The GitHub copy will remain."
      : "Move to Drive queued. The GitHub copy is removed only after Drive confirms the upload.",
  );
}

heldBody.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  button.disabled = true;
  try {
    if (button.dataset.action === "play-held") {
      const item = heldItems.find((held) => held.id === button.dataset.id);
      if (!item) throw new Error("Held video no longer exists");
      openPlayer({
        src: `/api/held/${encodeURIComponent(item.id)}/stream`,
        filename: item.filename,
        meta: `@${item.username} · started ${formatHeldStamp(item.started_at)} ET · ${formatDuration(Number(item.duration_seconds))} · GitHub storage`,
      });
    } else if (button.dataset.action === "copy-held-to-drive" ||
               button.dataset.action === "move-held-to-drive") {
      const mode = button.dataset.action === "copy-held-to-drive" ? "copy" : "move";
      if (!window.confirm(
        `${mode === "copy" ? "Copy" : "Move"} this video to Google Drive?` +
        (mode === "copy" ? " The GitHub copy will remain." : " The GitHub copy is removed only after Drive confirms."),
      )) return;
      await transferHeldToDrive(button.dataset.id, mode);
    } else if (button.dataset.action === "delete-held") {
      if (!window.confirm("Permanently delete this video from GitHub storage? This cannot be undone.")) {
        return;
      }
      await api(`/api/held/${encodeURIComponent(button.dataset.id)}`, { method: "DELETE" });
      showNotice("GitHub deletion queued. The row disappears after the asset is removed.");
    }
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

heldCopyAll.addEventListener("click", async () => {
  if (!window.confirm("Copy all GitHub-stored videos to Drive and keep the GitHub copies?")) return;
  heldCopyAll.disabled = true;
  try {
    await api("/api/held/copy-all", { method: "POST", body: "{}" });
    showNotice("Copy to Drive queued for all GitHub-stored videos; the GitHub copies will remain.");
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    heldCopyAll.disabled = heldStoredCount === 0;
  }
});

heldMoveAll.addEventListener("click", async () => {
  if (!window.confirm("Move all GitHub-stored videos to Drive? The GitHub copies are removed only after Drive confirms each upload.")) return;
  heldMoveAll.disabled = true;
  try {
    await api("/api/held/move-all", { method: "POST", body: "{}" });
    showNotice("Move to Drive queued for all GitHub-stored videos.");
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    heldMoveAll.disabled = heldStoredCount === 0;
  }
});

heldRefresh.addEventListener("click", async () => {
  heldRefresh.disabled = true;
  try {
    await fetchHeldPage();
  } catch (error) {
    heldSummary.textContent = `Could not refresh GitHub videos: ${error.message}`;
    showNotice(error.message, true);
  } finally {
    heldRefresh.disabled = false;
  }
});

recordingsBody.addEventListener("click", async (event) => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  if (button.dataset.action === "copy-recording-to-github" ||
      button.dataset.action === "move-recording-to-github") {
    const mode = button.dataset.action === "copy-recording-to-github" ? "copy" : "move";
    if (!window.confirm(
      `${mode === "copy" ? "Copy" : "Move"} ${button.dataset.filename} to GitHub?` +
      (mode === "copy" ? " The Drive copy will remain." : " The Drive copy is removed only after GitHub confirms."),
    )) return;
    button.disabled = true;
    try {
      await api(
        `/api/recordings/${encodeURIComponent(button.dataset.driveId)}/transfer-to-github`,
        { method: "POST", body: JSON.stringify({ mode }) },
      );
      showNotice(
        mode === "copy"
          ? "Copy to GitHub queued. The Drive copy will remain."
          : "Move to GitHub queued. The Drive copy is removed only after GitHub confirms.",
      );
    } catch (error) {
      showNotice(error.message, true);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (button.dataset.action !== "delete-recording") return;
  if (!window.confirm(`Permanently delete ${button.dataset.filename} from Google Drive and LIVEVAULT?`)) return;
  button.disabled = true;
  try {
    await api(`/api/recordings/${encodeURIComponent(button.dataset.driveId)}`, {
      method: "DELETE",
    });
    showNotice("Recording deletion queued. The row will disappear after Google Drive confirms deletion.");
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    button.disabled = false;
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST" });
    showLogin();
    showNotice("Signed out.");
  } catch (error) {
    showNotice(error.message, true);
  }
});

// LIVEVAULT:day-player
const playerForm = document.querySelector("#player-form");
const playerAccount = document.querySelector("#player-account");
const playerBasis = document.querySelector("#player-basis");
const playerDay = document.querySelector("#player-day");
const playerLoad = document.querySelector("#player-load");
const playerSummary = document.querySelector("#player-summary");
const playerVideo = document.querySelector("#player-video");
const playerSeek = document.querySelector("#player-seek");
const playerClock = document.querySelector("#player-clock");
const playerPlaylist = document.querySelector("#player-playlist");
let playerParts = [];
let playerIndex = 0;
let playerPendingSeek = null;
let playerScrubbing = false;
let playerDaysRequest = 0;

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = String(Math.floor(total / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((total % 3600) / 60)).padStart(2, "0");
  return `${hours}:${minutes}:${String(total % 60).padStart(2, "0")}`;
}

function formatStamp(stamp) {
  return typeof stamp === "string" && stamp.length === 15
    ? `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)} ${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}`
    : String(stamp || "");
}

function playerTotal() {
  return playerParts.reduce((sum, part) => sum + part.duration, 0);
}

function playerElapsed() {
  let elapsed = 0;
  for (let i = 0; i < playerIndex; i += 1) elapsed += playerParts[i].duration;
  return elapsed + (Number.isFinite(playerVideo.currentTime) ? playerVideo.currentTime : 0);
}

function updatePlayerTimeline() {
  const total = playerTotal();
  const elapsed = playerElapsed();
  playerClock.textContent = `${formatClock(elapsed)} / ${total > 0 ? formatClock(total) : "--:--:--"}`;
  if (!playerScrubbing) {
    playerSeek.value = total > 0 ? String(Math.min(1000, Math.round((elapsed / total) * 1000))) : "0";
  }
}

function highlightPlayerPart() {
  for (const button of playerPlaylist.querySelectorAll("button[data-index]")) {
    button.classList.toggle("active", Number(button.dataset.index) === playerIndex);
  }
}

function renderPlayerPlaylist() {
  playerPlaylist.replaceChildren();
  let lastSession = null;
  playerParts.forEach((part, index) => {
    if (part.session !== lastSession) {
      lastSession = part.session;
      const heading = document.createElement("li");
      heading.className = "player-session";
      heading.textContent = part.session ? `Live started ${formatStamp(part.session)} ET` : "Recording";
      playerPlaylist.append(heading);
    }
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "player-part secondary";
    button.dataset.index = String(index);
    button.textContent =
      `${part.storage === "github" ? "GitHub" : "Drive"} · ` +
      `Part ${String(part.part).padStart(3, "0")} · ${formatDuration(part.duration)} · ${formatBytes(part.size)}`;
    item.append(button);
    playerPlaylist.append(item);
  });
  highlightPlayerPart();
}

function playPart(index, offset = 0, autoplay = true) {
  playerIndex = index;
  playerPendingSeek = offset > 0 ? offset : null;
  playerVideo.src = playerParts[index].src;
  playerVideo.load();
  highlightPlayerPart();
  if (autoplay) playerVideo.play().catch(() => {});
}

// items: [{ src, session, part_number, filename, file_size, duration_seconds }]
function startPlaylist(items, title) {
  playerParts = items.map((item) => ({
    src: item.src,
    session: item.session,
    part: item.part_number,
    filename: item.filename,
    size: item.file_size,
    duration: Number(item.duration_seconds) > 0 ? Number(item.duration_seconds) : 0,
    storage: item.storage,
  }));
  playerIndex = 0;
  playerPendingSeek = null;
  renderPlayerPlaylist();
  if (!playerParts.length) {
    playerVideo.pause();
    playerVideo.removeAttribute("src");
    playerVideo.load();
    playerSummary.textContent = "No recordings found for that day.";
    updatePlayerTimeline();
    return;
  }
  const total = playerTotal();
  const lives = new Set(playerParts.map((part) => part.session)).size;
  playerSummary.textContent =
    `${title}: ${playerParts.length} part(s) from ${lives} live(s)` +
    `${total > 0 ? `, ${formatDuration(total)} total` : ""}. Playing continuously.`;
  playPart(0, 0, true);
  document.querySelector("#player-panel").scrollIntoView({ behavior: "smooth", block: "start" });
}

async function loadPlayerDays() {
  const account = playerAccount.value;
  if (!account) {
    playerDay.replaceChildren();
    playerLoad.disabled = true;
    return;
  }
  const requestId = ++playerDaysRequest;
  try {
    const data = await api(`/api/play/days?${new URLSearchParams({ account, basis: playerBasis.value })}`);
    if (requestId !== playerDaysRequest) return;
    const previous = playerDay.value;
    playerDay.replaceChildren();
    for (const day of data.days) {
      const lives = `${day.sessions} live${day.sessions === 1 ? "" : "s"}`;
      playerDay.add(new Option(`${day.date} · ${lives} · ${formatDuration(day.total_seconds)}`, day.date));
    }
    if (data.days.some((day) => day.date === previous)) playerDay.value = previous;
    playerLoad.disabled = !data.days.length;
  } catch (error) {
    showNotice(error.message, true);
  }
}

function updatePlayerAccounts(usernames) {
  const previous = playerAccount.value;
  playerAccount.replaceChildren();
  for (const username of usernames) playerAccount.add(new Option(username, username));
  if (usernames.includes(previous)) playerAccount.value = previous;
  if (playerAccount.value !== previous || !playerDay.options.length) loadPlayerDays();
}

playerAccount.addEventListener("change", loadPlayerDays);
playerBasis.addEventListener("change", loadPlayerDays);

playerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!playerAccount.value || !playerDay.value) return;
  playerLoad.disabled = true;
  try {
    const params = new URLSearchParams({
      account: playerAccount.value,
      date: playerDay.value,
      basis: playerBasis.value,
    });
    const data = await api(`/api/play/day?${params}`);
    startPlaylist(data.parts, `${data.account} · ${data.date}`);
  } catch (error) {
    showNotice(error.message, true);
  } finally {
    playerLoad.disabled = !playerDay.options.length;
  }
});

playerPlaylist.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-index]");
  if (button) playPart(Number(button.dataset.index), 0, true);
});

playerVideo.addEventListener("loadedmetadata", () => {
  const part = playerParts[playerIndex];
  if (part && part.duration <= 0 && Number.isFinite(playerVideo.duration)) {
    part.duration = playerVideo.duration;
  }
  if (playerPendingSeek !== null) {
    playerVideo.currentTime = Math.min(playerPendingSeek, playerVideo.duration || playerPendingSeek);
    playerPendingSeek = null;
  }
  updatePlayerTimeline();
});
playerVideo.addEventListener("timeupdate", updatePlayerTimeline);
playerVideo.addEventListener("ended", () => {
  if (playerIndex + 1 < playerParts.length) playPart(playerIndex + 1, 0, true);
});
playerVideo.addEventListener("error", () => {
  if (!playerParts[playerIndex]) return;
  showNotice(
    `Playback failed for part ${String(playerParts[playerIndex].part).padStart(3, "0")}. ` +
    "Check that the source storage credentials and playback permissions are configured.",
    true,
  );
});

playerSeek.addEventListener("input", () => {
  playerScrubbing = true;
  const total = playerTotal();
  playerClock.textContent =
    `${formatClock((total * Number(playerSeek.value)) / 1000)} / ${total > 0 ? formatClock(total) : "--:--:--"}`;
});
playerSeek.addEventListener("change", () => {
  playerScrubbing = false;
  const total = playerTotal();
  if (!playerParts.length || total <= 0) return;
  let target = (total * Number(playerSeek.value)) / 1000;
  for (let i = 0; i < playerParts.length; i += 1) {
    const length = playerParts[i].duration;
    if (target < length || i === playerParts.length - 1) {
      const offset = Math.max(0, Math.min(target, length || target));
      if (i === playerIndex) playerVideo.currentTime = offset;
      else playPart(i, offset, !playerVideo.paused);
      return;
    }
    target -= length;
  }
});

loadDashboard().catch((error) => {
  if (error.message !== "Please log in") showNotice(error.message, true);
});

window.setInterval(() => {
  if (!dashboard.classList.contains("hidden")) {
    loadDashboard(true).catch((error) => showNotice(error.message, true));
  }
}, 30_000);

window.setInterval(updateRecordingElapsed, 1_000);

// LIVEVAULT in-site player
const playerDialog = document.querySelector("#player-dialog");
const recordingVideo = document.querySelector("#recording-video");
const playerTitle = document.querySelector("#player-title");
const playerMeta = document.querySelector("#player-meta");
const playerError = document.querySelector("#player-error");

function stopPlayerMedia() {
  recordingVideo.pause();
  recordingVideo.removeAttribute("src");
  recordingVideo.load();
}

function openPlayer({ driveId, src, filename, meta, driveUrl }) {
  const mediaUrl = src || `/api/recordings/${encodeURIComponent(driveId)}/stream`;
  playerTitle.textContent = filename;
  playerMeta.textContent = meta;
  playerError.classList.add("hidden");
  recordingVideo.src = mediaUrl;
  if (!playerDialog.open) playerDialog.showModal();
  recordingVideo.play().catch(() => {});
}

recordingsBody.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-action='play-recording']");
  if (!button) return;
  openPlayer(button.dataset);
});

recordingVideo.addEventListener("error", async () => {
  const src = recordingVideo.getAttribute("src");
  if (!src) return;
  let message = "Your browser could not play this recording (it may use a codec your browser does not support).";
  try {
    const probe = await fetch(src, {
      credentials: "same-origin",
      headers: { Range: "bytes=0-0" },
    });
    if (!probe.ok) {
      const body = await probe.json().catch(() => ({}));
      message = body.error || `Playback failed (${probe.status})`;
      if (probe.status === 401) {
        playerDialog.close();
        showLogin();
        return;
      }
    }
  } catch {
    message = "Could not reach the server to play this recording.";
  }
  playerError.textContent = message;
  playerError.classList.remove("hidden");
});

document.querySelector("#player-close").addEventListener("click", () => playerDialog.close());
playerDialog.addEventListener("click", (event) => {
  if (event.target === playerDialog) playerDialog.close();
});
playerDialog.addEventListener("close", stopPlayerMedia);

// LIVEVAULT no right-click on player
recordingVideo.addEventListener("contextmenu", (event) => event.preventDefault());
