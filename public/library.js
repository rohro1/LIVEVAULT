(() => {
  "use strict";
  const dashboard = document.querySelector("#dashboard");
  const driveBody = document.querySelector("#recordings");
  const anchor = driveBody ? driveBody.closest("section") : null;
  if (!dashboard || !anchor || document.querySelector("#gh-library")) return;

  const TEMPLATE = `
    <section class="panel" id="gh-transfer-panel">
      <div class="section-title">
        <div>
          <h2>Drive to GitHub transfer</h2>
          <p>Scan the current LIVEVAULT folders in Google Drive and copy videos that are not in GitHub yet. Dashboard rows are not used as the source inventory; GitHub matches are skipped and Drive originals stay in place.</p>
        </div>
        <div class="row-actions">
          <button id="gh-open-picker" type="button">Copy from Drive</button>
        </div>
      </div>
      <div class="lv-stats">
        <div class="lv-stat"><b id="gh-stat-github">-</b><span>In GitHub</span></div>
        <div class="lv-stat"><b id="gh-stat-drive">-</b><span>Dashboard Drive rows</span></div>
        <div class="lv-stat"><b id="gh-stat-pending">-</b><span>Indexed pending</span></div>
        <div class="lv-stat"><b id="gh-stat-missing">-</b><span>Previously unavailable</span></div>
      </div>
      <p class="storage-updated">Drive counts above are dashboard index estimates. Each transfer scans the current Drive folders before deciding what to copy.</p>
      <p id="gh-notice" class="gh-notice" role="status" aria-live="polite"></p>
      <div id="gh-picker" class="gh-picker hidden">
        <div class="gh-picker-head">
          <strong>Choose Drive folders to scan</strong>
          <div class="row-actions">
            <button id="gh-select-all" class="secondary" type="button">Scan all Drives</button>
            <button id="gh-select-none" class="secondary" type="button">Clear</button>
          </div>
        </div>
        <ul id="gh-user-list" class="gh-user-list"></ul>
        <div id="gh-estimate" class="gh-estimate"></div>
        <div class="row-actions">
          <button id="gh-close-picker" class="secondary" type="button">Close</button>
          <button id="gh-retry-missing" class="secondary" type="button">Retry unavailable</button>
          <button id="gh-start" type="button">Start copy</button>
        </div>
      </div>
      <div id="gh-job" class="gh-job hidden">
        <div class="gh-job-head">
          <strong>Current transfer</strong>
          <span id="gh-job-pill" class="gh-pill">Queued</span>
        </div>
        <div id="gh-steps" class="gh-steps">
          <span>Queued</span><span>Counting</span><span>Transferring</span><span>Finished</span>
        </div>
        <div id="gh-bar" class="gh-bar"><div id="gh-bar-fill" class="gh-bar-fill"></div></div>
        <div class="gh-metrics">
          <div class="lv-stat"><b id="gh-m-files">-</b><span>Files</span></div>
          <div class="lv-stat"><b id="gh-m-size">-</b><span>Size</span></div>
          <div class="lv-stat"><b id="gh-m-speed">-</b><span>Speed</span></div>
          <div class="lv-stat"><b id="gh-m-eta">-</b><span>Time left</span></div>
        </div>
        <p id="gh-current" class="gh-current"></p>
        <div class="row-actions">
          <a id="gh-run-link" class="hidden" target="_blank" rel="noopener noreferrer">Open run on GitHub</a>
          <button id="gh-cancel" class="danger hidden" type="button">Stop transfer</button>
        </div>
      </div>
      <div class="gh-log-head">
        <strong>Transfer log</strong>
        <div class="row-actions">
          <label><input id="gh-problems" type="checkbox"> Problems only</label>
          <button id="gh-copy-log" class="secondary" type="button">Copy</button>
          <button id="gh-toggle-log" class="secondary" type="button" aria-expanded="false">Show log</button>
        </div>
      </div>
      <div id="gh-log" class="gh-log hidden" role="log" aria-live="polite" aria-label="Drive to GitHub transfer log"></div>
    </section>
    <section class="panel" id="gh-library">
      <div class="section-title">
        <div>
          <h2>GitHub video library</h2>
          <p>Browse recordings saved from Drive or recorded directly into GitHub. Filters stay in sync with the Drive Recordings section.</p>
        </div>
        <div class="row-actions">
          <button id="gh-refresh" class="secondary" type="button">Refresh library</button>
        </div>
      </div>
      <div class="gh-origin-tabs" role="tablist" aria-label="GitHub recording source">
        <button id="gh-origin-drive" class="gh-origin-tab" type="button" role="tab"
                aria-selected="true" data-origin="drive">
          <span>Saved from Drive</span>
          <small><b id="gh-origin-drive-count">-</b> videos · <b id="gh-origin-drive-size">-</b></small>
        </button>
        <button id="gh-origin-github" class="gh-origin-tab" type="button" role="tab"
                aria-selected="false" data-origin="github">
          <span>Recorded into GitHub</span>
          <small><b id="gh-origin-github-count">-</b> videos · <b id="gh-origin-github-size">-</b></small>
        </button>
      </div>
      <form id="gh-filter-form" class="recording-toolbar">
        <label>Search all columns
          <input name="search" data-library-filter type="search" maxlength="100" placeholder="Search recordings">
        </label>
        <label>Sort by
          <select name="sort" data-library-filter>
            <option value="uploaded_desc">Uploaded: newest first</option>
            <option value="uploaded_asc">Uploaded: oldest first</option>
            <option value="started_desc">Started: newest first</option>
            <option value="started_asc">Started: oldest first</option>
          </select>
        </label>
        <button id="gh-clear-filters" class="secondary" type="button">Clear filters</button>
        <output id="gh-count" aria-live="polite"></output>
      </form>
      <div class="table-wrap">
        <div class="recordings-table-content">
          <table class="gh-library-table">
            <thead>
              <tr>
                <th>Account</th><th>Started (New York)</th><th>Uploaded (New York)</th><th>Part</th>
                <th>Size</th><th>GitHub file</th><th>Duration</th><th>Actions</th>
              </tr>
              <tr class="recording-filter-row">
                <th>
                  <label class="sr-only" for="gh-filter-account">Filter by account</label>
                  <select id="gh-filter-account" form="gh-filter-form" name="account" data-library-filter>
                    <option value="">All accounts</option>
                  </select>
                </th>
                <th>
                  <div class="recording-filter-range">
                    <label for="gh-filter-started-from">From</label>
                    <input id="gh-filter-started-from" form="gh-filter-form" name="started_from" data-library-filter type="date" title="Started from">
                    <label for="gh-filter-started-to">To</label>
                    <input id="gh-filter-started-to" form="gh-filter-form" name="started_to" data-library-filter type="date" title="Started through">
                  </div>
                </th>
                <th>
                  <div class="recording-filter-range">
                    <label for="gh-filter-uploaded-from">From</label>
                    <input id="gh-filter-uploaded-from" form="gh-filter-form" name="uploaded_from" data-library-filter type="date" title="Uploaded from">
                    <label for="gh-filter-uploaded-to">To</label>
                    <input id="gh-filter-uploaded-to" form="gh-filter-form" name="uploaded_to" data-library-filter type="date" title="Uploaded through">
                  </div>
                </th>
                <th>
                  <label class="sr-only" for="gh-filter-part">Part number</label>
                  <input id="gh-filter-part" form="gh-filter-form" name="part" data-library-filter type="number" min="1" step="1" placeholder="Part #">
                </th>
                <th>
                  <div class="recording-filter-range">
                    <label for="gh-filter-size-min">Min MB</label>
                    <input id="gh-filter-size-min" form="gh-filter-form" name="size_min" data-library-filter type="number" min="0" step="0.1">
                    <label for="gh-filter-size-max">Max MB</label>
                    <input id="gh-filter-size-max" form="gh-filter-form" name="size_max" data-library-filter type="number" min="0" step="0.1">
                  </div>
                </th>
                <th>
                  <label class="sr-only" for="gh-filter-drive">Filter by file name or asset ID</label>
                  <input id="gh-filter-drive" form="gh-filter-form" name="drive" data-library-filter type="search" maxlength="100" placeholder="File name / ID">
                </th>
                <th>
                  <div class="recording-filter-range">
                    <label for="gh-filter-duration-min">Min min</label>
                    <input id="gh-filter-duration-min" form="gh-filter-form" name="duration_min" data-library-filter type="number" min="0" step="0.1">
                    <label for="gh-filter-duration-max">Max min</label>
                    <input id="gh-filter-duration-max" form="gh-filter-form" name="duration_max" data-library-filter type="number" min="0" step="0.1">
                  </div>
                </th>
                <th aria-label="No filter"></th>
              </tr>
            </thead>
            <tbody id="gh-recordings"></tbody>
          </table>
          <nav id="gh-pagination" class="recordings-pagination" aria-label="GitHub library pages">
            <button class="secondary" data-gh-page-action="first" type="button">First</button>
            <button class="secondary" data-gh-page-action="previous" type="button">Previous</button>
            <span id="gh-page" aria-live="polite"></span>
            <button class="secondary" data-gh-page-action="next" type="button">Next</button>
            <button class="secondary" data-gh-page-action="last" type="button">Last</button>
          </nav>
        </div>
      </div>
    </section>`;
  anchor.insertAdjacentHTML("beforebegin", TEMPLATE);

  const $ = (selector) => document.querySelector(selector);
  const OPEN = new Set(["queued", "scanning", "running"]);
  const notice = $("#gh-notice"), body = $("#gh-recordings"), countOutput = $("#gh-count");
  const pageLabel = $("#gh-page"), pagination = $("#gh-pagination"), accountFilter = $("#gh-filter-account");
  const refreshButton = $("#gh-refresh"), filters = [...document.querySelectorAll("[data-library-filter]")];
  const originTabs = [...document.querySelectorAll(".gh-origin-tab")];
  const picker = $("#gh-picker"), userList = $("#gh-user-list"), estimate = $("#gh-estimate");
  const startButton = $("#gh-start"), openPicker = $("#gh-open-picker");
  const jobBox = $("#gh-job"), logBox = $("#gh-log");

  let plan = null, selected = new Set(), pageState = { page: 1, pages: 0, total: 0 };
  let libraryOrigin = "drive";
  let jobId = null, lastEventId = 0, logLines = [], jobActive = false, jobStatusSeen = null;
  let ghVisible = false, logOpen = false, problemsOnly = false, syncing = false, busy = false;
  let requestId = 0, filterTimer = null, lastLibraryLoad = 0, lastJobLoad = 0, lastPlanLoad = 0, lastAutoSync = 0;

  function showNotice(message, error = false) {
    notice.textContent = message;
    notice.classList.toggle("error", error);
  }
  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin", ...options,
      headers: { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers },
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
    return result;
  }
  function safeUrl(value) {
    try {
      const url = new URL(value);
      const host = url.hostname;
      return url.protocol === "https:" && (host === "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com"))
        ? url.toString() : "";
    } catch { return ""; }
  }
  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "-";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes, unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
    return `${value.toFixed(unit === 0 ? 0 : unit >= 3 ? 2 : 1)} ${units[unit]}`;
  }
  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "Unavailable";
    const total = Math.round(seconds), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return h ? `${h}h ${m}m ${s}s` : m ? `${m}m ${s}s` : `${s}s`;
  }
  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return "-";
    if (seconds < 60) return "under 1 min";
    const m = Math.round(seconds / 60);
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }
  function formatUploadedTime(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "-";
    return date.toLocaleString([], { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "America/New_York" });
  }
  function link(text, href) {
    const safe = safeUrl(href);
    if (!safe) return document.createTextNode(text);
    const a = document.createElement("a");
    a.href = safe; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = text;
    return a;
  }

  // ---------------------------------------------------------------- library table
  function libraryUrl() {
    const params = new URLSearchParams({
      page: String(pageState.page),
      sort: filters.find((f) => f.name === "sort").value,
      origin: libraryOrigin,
    });
    for (const filter of filters) {
      if (filter.name === "sort") continue;
      const value = filter.value.trim();
      if (value) params.set(filter.name, value);
    }
    return `/api/gh/library?${params}`;
  }
  function renderLibrary(data) {
    body.replaceChildren();
    pageState = { page: data.page, pages: data.pages, total: data.total };
    for (const origin of ["drive", "github"]) {
      const summary = data.origins?.[origin] || { count: 0, bytes: 0 };
      $(`#gh-origin-${origin}-count`).textContent = String(summary.count);
      $(`#gh-origin-${origin}-size`).textContent = formatBytes(summary.bytes);
    }
    const chosen = accountFilter.value;
    accountFilter.replaceChildren(new Option("All accounts", ""));
    const usernames = [...new Set([...data.usernames, chosen].filter(Boolean))].sort((a, b) => a.localeCompare(b));
    for (const username of usernames) accountFilter.add(new Option(username, username));
    accountFilter.value = chosen;
    if (!data.recordings.length) {
      const row = document.createElement("tr"), cell = document.createElement("td");
      cell.colSpan = 8; cell.className = "empty-state";
      cell.textContent = data.total ? "No recordings match these filters."
        : data.synced_at ? "No GitHub recordings found yet." : "Library has not been synced yet.";
      row.append(cell); body.append(row);
    }
    for (const rec of data.recordings) {
      const row = document.createElement("tr"), s = rec.started_at;
      const started = s.length === 15 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}` : s;
      for (const value of [rec.username, started, formatUploadedTime(rec.created_at)]) {
        const cell = document.createElement("td"); cell.textContent = value; row.append(cell);
      }
      const part = document.createElement("td");
      const partLabel = `part${String(rec.part_number).padStart(3, "0")}`;
      if (rec.source === "held") part.textContent = partLabel;
      else part.append(link(partLabel, rec.release_url));
      const size = document.createElement("td"); size.textContent = formatBytes(rec.file_size);
      const file = document.createElement("td");
      const playButton = document.createElement("button");
      playButton.className = "secondary";
      playButton.type = "button";
      playButton.textContent = "Play";
      playButton.addEventListener("click", () => {
        const src = rec.source === "held" && /^held_[0-9a-f]{24}$/.test(rec.held_id || "")
          ? `/api/held/${encodeURIComponent(rec.held_id)}/stream`
          : rec.download_url;
        if (!src) {
          showNotice("This recording does not have a playable GitHub file URL.", true);
          return;
        }
        if (typeof window.lvOpenRecordingPlayer !== "function") {
          showNotice("The video player is not ready. Refresh the page and try again.", true);
          return;
        }
        window.lvOpenRecordingPlayer({
          src,
          filename: rec.filename,
          meta: `@${rec.username} · started ${started} ET · ${partLabel} · ${formatDuration(rec.duration_seconds)}`,
        });
      });
      file.append(playButton);
      const duration = document.createElement("td"); duration.textContent = formatDuration(rec.duration_seconds);
      if (duration.textContent === "Unavailable") duration.title = "No matching Drive entry with a known duration.";
      const actions = document.createElement("td");
      if (rec.source === "held" && /^held_[0-9a-f]{24}$/.test(rec.held_id || "")) {
        const controls = document.createElement("div");
        controls.className = "row-actions";
        for (const [action, label] of [["copy-held-to-drive", "Copy to Drive"], ["move-held-to-drive", "Move to Drive"]]) {
          const button = document.createElement("button");
          button.className = "secondary";
          button.type = "button";
          button.dataset.action = action;
          button.dataset.id = rec.held_id;
          button.textContent = label;
          controls.append(button);
        }
        actions.append(controls);
      } else {
        actions.append(link("View release", rec.release_url));
      }
      row.append(part, size, file, duration, actions);
      body.append(row);
    }
    const first = data.total ? (data.page - 1) * data.page_size + 1 : 0;
    countOutput.textContent = data.total ? `Showing ${first}-${Math.min(data.page * data.page_size, data.total)} of ${data.total}` : "0 recordings";
    pageLabel.textContent = `Page ${data.page} of ${Math.max(1, data.pages)}`;
    for (const button of pagination.querySelectorAll("button[data-gh-page-action]")) {
      const action = button.dataset.ghPageAction;
      button.disabled = action === "first" || action === "previous" ? data.page <= 1 : data.page >= data.pages;
    }
    if (data.truncated) showNotice("Library sync hit its request budget; showing the newest releases. Press Refresh library to continue.", true);
  }
  async function syncLibrary(manual = false) {
    if (syncing) return null;
    syncing = true; refreshButton.disabled = true;
    try {
      const result = await api("/api/gh/library/sync", { method: "POST", body: "{}" });
      if (manual) showNotice(result.skipped
        ? "Library was synced moments ago."
        : `Release assets synced: ${result.assets} video(s) in ${result.releases} folder(s). Held videos are included in the library.`);
      return result;
    } catch (error) {
      showNotice(`Library sync failed: ${error.message}`, true);
      return null;
    } finally { syncing = false; refreshButton.disabled = false; }
  }
  async function loadLibrary() {
    const id = ++requestId;
    const data = await api(libraryUrl());
    if (id !== requestId) return;
    renderLibrary(data);
    lastLibraryLoad = Date.now();
    if (data.stale && Date.now() - lastAutoSync > 5 * 60_000) {
      lastAutoSync = Date.now();
      if (await syncLibrary(false)) {
        const fresh = await api(libraryUrl());
        if (id === requestId) renderLibrary(fresh);
      }
    }
  }
  async function refreshLibrary() {
    try { await loadLibrary(); } catch (error) { showNotice(error.message, true); }
  }

  // ---------------------------------------------------------------- plan + picker
  function renderStats() {
    if (!plan) return;
    $("#gh-stat-github").textContent = String(plan.totals.github_total);
    $("#gh-stat-drive").textContent = String(plan.totals.drive_total);
    $("#gh-stat-pending").textContent = plan.totals.pending ? `${plan.totals.pending} · ${formatBytes(plan.totals.pending_bytes)}` : "0";
    $("#gh-stat-missing").textContent = String(plan.totals.unavailable);
    if (plan.library_truncated) {
      showNotice("The GitHub library scan hit its request limit. The transfer worker checks GitHub again and skips files that already exist.", true);
    } else if (notice.textContent.startsWith("The GitHub library scan hit its request limit.")) {
      showNotice("");
    }
  }
  function updateEstimate() {
    if (!plan) return;
    if (selected.has("all")) {
      estimate.textContent = "The transfer will scan all current LIVEVAULT folders in Google Drive, then skip videos already in GitHub.";
      startButton.disabled = jobActive;
      return;
    }
    const chosen = plan.users.filter((u) => selected.has(u.username));
    estimate.textContent = chosen.length
      ? "Selected accounts will be scanned from their current LIVEVAULT Drive folders; dashboard counts are not used to decide what is copied."
      : "Select all Drive folders or one or more accounts to scan.";
    startButton.disabled = !selected.size || jobActive;
  }
  function renderPicker() {
    if (!plan) return;
    userList.replaceChildren();
    const allItem = document.createElement("li"), allLabel = document.createElement("label");
    allLabel.className = "gh-user";
    const allBox = document.createElement("input");
    allBox.type = "checkbox";
    allBox.value = "all";
    allBox.checked = selected.has("all");
    const allName = document.createElement("span");
    allName.className = "gh-user-name";
    allName.textContent = "All LIVEVAULT folders";
    const allMeta = document.createElement("span");
    allMeta.className = "gh-user-meta";
    allMeta.textContent = "Scan every configured Drive";
    allLabel.classList.toggle("is-checked", allBox.checked);
    allBox.addEventListener("change", () => {
      selected = allBox.checked ? new Set(["all"]) : new Set();
      renderPicker();
    });
    allLabel.append(allBox, allName, allMeta);
    allItem.append(allLabel);
    userList.append(allItem);
    for (const user of plan.users) {
      const item = document.createElement("li"), label = document.createElement("label");
      label.className = "gh-user";
      const box = document.createElement("input");
      box.type = "checkbox"; box.value = user.username; box.checked = selected.has(user.username);
      const name = document.createElement("span"); name.className = "gh-user-name"; name.textContent = user.username;
      const meta = document.createElement("span"); meta.className = "gh-user-meta";
      meta.textContent = "Scan current Drive folder";
      label.classList.toggle("is-checked", box.checked);
      box.addEventListener("change", () => {
        selected.delete("all");
        allBox.checked = false;
        allLabel.classList.remove("is-checked");
        if (box.checked) selected.add(user.username); else selected.delete(user.username);
        label.classList.toggle("is-checked", box.checked);
        updateEstimate();
      });
      label.append(box, name, meta); item.append(label); userList.append(item);
    }
    updateEstimate();
  }
  async function loadPlan() {
    plan = await api("/api/gh/plan");
    lastPlanLoad = Date.now();
    renderStats();
    if (!picker.classList.contains("hidden")) renderPicker();
  }

  // ---------------------------------------------------------------- job + log
  function renderLog() {
    logBox.replaceChildren();
    const lines = problemsOnly ? logLines.filter((l) => l.level === "warn" || l.level === "error") : logLines;
    if (!lines.length) {
      const empty = document.createElement("div");
      empty.className = "info";
      empty.textContent = logLines.length ? "No problems logged." : "No transfer activity yet.";
      logBox.append(empty);
      return;
    }
    for (const line of lines) {
      const row = document.createElement("div"), time = document.createElement("time"), text = document.createElement("span");
      row.className = line.level;
      time.textContent = new Date(line.created_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "America/New_York" });
      text.textContent = line.message;
      row.append(time, text); logBox.append(row);
    }
    logBox.scrollTop = logBox.scrollHeight;
  }
  function applyLogOpen() {
    logBox.classList.toggle("hidden", !logOpen);
    $("#gh-toggle-log").textContent = logOpen ? "Hide log" : "Show log";
    $("#gh-toggle-log").setAttribute("aria-expanded", String(logOpen));
    if (logOpen) renderLog();
  }
  function renderJob(data) {
    const job = data.job;
    if (!job) { jobBox.classList.add("hidden"); return; }
    jobBox.classList.remove("hidden");
    const status = job.status, terminal = !OPEN.has(status);
    const stage = { queued: 0, scanning: 1, running: 2, completed: 3, failed: 3, cancelled: 3 }[status];
    const reached = job.total_bytes > 0 ? 2 : job.started_at ? 1 : 0;
    [...$("#gh-steps").children].forEach((step, i) => {
      step.className = "";
      if (status === "completed") step.className = "is-done";
      else if (status === "failed" || status === "cancelled") step.className = i < reached ? "is-done" : i === reached ? "is-failed" : "";
      else step.className = i < stage ? "is-done" : i === stage ? "is-active" : "";
    });
    const pill = $("#gh-job-pill");
    pill.className = `gh-pill ${status}`;
    pill.textContent = data.stalled ? "Stalled" : { queued: "Queued", scanning: "Counting", running: "Transferring", completed: "Finished", failed: "Failed", cancelled: "Stopped" }[status];

    const partial = status === "running" ? (job.current_size || 0) * (job.current_pct || 0) / 100 : 0;
    const doneBytes = Math.min(job.total_bytes || 0, job.done_bytes + partial);
    const pct = status === "completed" ? 100 : job.total_bytes ? (doneBytes / job.total_bytes) * 100 : 0;
    const bar = $("#gh-bar");
    bar.className = `gh-bar${status === "scanning" || status === "queued" ? " is-scanning" : status === "running" && !data.stalled ? " is-running" : status === "failed" ? " is-failed" : ""}`;
    $("#gh-bar-fill").style.width = `${Math.max(0, Math.min(100, pct)).toFixed(1)}%`;

    const started = Date.parse(job.started_at || job.created_at);
    const end = terminal && job.finished_at ? Date.parse(job.finished_at) : Date.now();
    const elapsed = Math.max(0, (end - started) / 1000);
    const speed = elapsed >= 8 && doneBytes > 0 ? doneBytes / elapsed : 0;
    $("#gh-m-files").textContent = job.total_files ? `${job.done_files} / ${job.total_files}${job.failed_files ? ` (${job.failed_files} failed)` : ""}` : String(job.done_files);
    $("#gh-m-size").textContent = job.total_bytes ? `${formatBytes(doneBytes)} / ${formatBytes(job.total_bytes)}` : "-";
    $("#gh-m-speed").textContent = speed ? `${formatBytes(speed)}/s` : "-";
    $("#gh-m-eta").textContent = terminal ? (job.finished_at ? formatEta(elapsed) : "-")
      : speed && job.total_bytes ? formatEta((job.total_bytes - doneBytes) / speed) : "Calculating";
    const current = $("#gh-current");
    current.classList.toggle("warn", Boolean(data.stalled));
    current.textContent = data.stalled ? "No update from the worker for over 10 minutes. It may have stopped; check the run on GitHub."
      : status === "queued" ? "Waiting for GitHub to start the transfer worker, usually under a minute."
      : status === "scanning" ? "Counting what is already in GitHub and what is left in Drive."
      : status === "running" ? (job.current_file ? `${job.current_phase || "Working on"} ${job.current_file} (${Math.round(job.current_pct || 0)}%)` : "Starting the next file.")
      : `${job.done_files} copied (including files already in GitHub), ${job.failed_files} failed, ${job.skipped_files} skipped.`;
    const run = $("#gh-run-link");
    run.classList.toggle("hidden", !safeUrl(job.run_url));
    if (safeUrl(job.run_url)) run.href = safeUrl(job.run_url);
    $("#gh-cancel").classList.toggle("hidden", !(OPEN.has(status) && !terminal));
  }
  async function loadJob() {
    const data = await api(`/api/gh/transfer?after=${jobId ? lastEventId : 0}&job=${encodeURIComponent(jobId || "")}`);
    lastJobLoad = Date.now();
    if (data.job && data.job.job_id !== jobId) { jobId = data.job.job_id; logLines = []; lastEventId = 0; }
    if (data.events.length) {
      logLines.push(...data.events);
      logLines = logLines.slice(-500);
      lastEventId = data.events[data.events.length - 1].id;
      if (logOpen) renderLog();
    }
    const wasActive = jobActive;
    jobActive = Boolean(data.active);
    if (jobActive) document.documentElement.dataset.transfer = "running"; else delete document.documentElement.dataset.transfer;
    openPicker.disabled = jobActive;
    renderJob(data);
    if (wasActive && !jobActive) {
      showNotice(data.job && data.job.status === "completed" ? "Transfer finished. Refreshing the library." : "Transfer ended. Check the log for details.", data.job && data.job.status === "failed");
      await syncLibrary(false);
      await loadPlan().catch(() => {});
      await refreshLibrary();
    }
    if (jobActive && !logOpen && !jobStatusSeen) { logOpen = true; applyLogOpen(); }
    jobStatusSeen = jobActive ? "active" : null;
    updateEstimate();
  }

  // ---------------------------------------------------------------- events
  for (const filter of filters) {
    const eventName = filter.type === "search" || filter.type === "number" ? "input" : "change";
    filter.addEventListener(eventName, () => {
      pageState.page = 1;
      window.dispatchEvent(new CustomEvent("lv:recording-filters", {
        detail: {
          source: "github",
          debounce: eventName === "input",
          values: Object.fromEntries(filters.filter((item) => item.name !== "drive_account")
            .map((item) => [item.name, item.value])),
        },
      }));
      if (eventName === "input") { clearTimeout(filterTimer); filterTimer = setTimeout(refreshLibrary, 250); }
      else refreshLibrary();
    });
  }
  for (const tab of originTabs) {
    tab.addEventListener("click", () => {
      libraryOrigin = tab.dataset.origin;
      pageState.page = 1;
      for (const candidate of originTabs) {
        const active = candidate === tab;
        candidate.setAttribute("aria-selected", String(active));
        candidate.tabIndex = active ? 0 : -1;
      }
      refreshLibrary();
    });
  }
  let sharedFilterTimer = null;
  window.addEventListener("lv:recording-filters", (event) => {
    if (event.detail.source === "github") return;
    for (const filter of filters) {
      if (filter.name !== "drive_account" && Object.hasOwn(event.detail.values, filter.name)) {
        filter.value = event.detail.values[filter.name];
      }
    }
    pageState.page = 1;
    if (event.detail.debounce) {
      clearTimeout(sharedFilterTimer);
      sharedFilterTimer = setTimeout(refreshLibrary, 250);
    } else refreshLibrary();
  });
  $("#gh-filter-form").addEventListener("submit", (e) => e.preventDefault());
  $("#gh-clear-filters").addEventListener("click", () => {
    for (const f of filters) f.value = f.name === "sort" ? "uploaded_desc" : "";
    window.dispatchEvent(new CustomEvent("lv:recording-filters", {
      detail: {
        source: "github",
        debounce: false,
        values: Object.fromEntries(filters.filter((item) => item.name !== "drive_account")
          .map((item) => [item.name, item.value])),
      },
    }));
    pageState.page = 1; refreshLibrary();
  });
  pagination.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-gh-page-action]");
    if (!button || button.disabled) return;
    pageState.page = { first: 1, previous: pageState.page - 1, next: pageState.page + 1, last: Math.max(1, pageState.pages) }[button.dataset.ghPageAction];
    refreshLibrary();
  });
  refreshButton.addEventListener("click", async () => {
    showNotice("Syncing GitHub releases...");
    await syncLibrary(true);
    await refreshLibrary();
    await loadPlan().catch((e) => showNotice(e.message, true));
  });
  openPicker.addEventListener("click", async () => {
    if (!picker.classList.contains("hidden")) { picker.classList.add("hidden"); return; }
    try {
      await loadPlan();
      selected = new Set(["all"]);
      picker.classList.remove("hidden");
      renderPicker();
    } catch (error) { showNotice(error.message, true); }
  });
  $("#gh-close-picker").addEventListener("click", () => picker.classList.add("hidden"));
  $("#gh-select-all").addEventListener("click", () => {
    selected = new Set(["all"]); renderPicker();
  });
  $("#gh-select-none").addEventListener("click", () => { selected.clear(); renderPicker(); });
  $("#gh-retry-missing").addEventListener("click", async () => {
    try { await api("/api/gh/transfer/retry-unavailable", { method: "POST", body: "{}" }); await loadPlan(); showNotice("Unavailable files will be retried on the next transfer."); }
    catch (error) { showNotice(error.message, true); }
  });
  startButton.addEventListener("click", async () => {
    startButton.disabled = true;
    try {
      await api("/api/gh/transfer", {
        method: "POST",
        body: JSON.stringify({ accounts: selected.has("all") ? ["all"] : [...selected] }),
      });
      picker.classList.add("hidden");
      jobId = null; lastEventId = 0; logLines = []; logOpen = true; applyLogOpen();
      showNotice("Transfer queued.");
      await loadJob();
    } catch (error) { showNotice(error.message, true); }
    finally { updateEstimate(); }
  });
  $("#gh-cancel").addEventListener("click", async () => {
    if (!window.confirm("Stop the transfer? Files already copied stay in GitHub.")) return;
    try { await api("/api/gh/transfer/cancel", { method: "POST", body: "{}" }); await loadJob(); }
    catch (error) { showNotice(error.message, true); }
  });
  $("#gh-toggle-log").addEventListener("click", () => { logOpen = !logOpen; applyLogOpen(); });
  $("#gh-problems").addEventListener("change", (e) => { problemsOnly = e.target.checked; renderLog(); });
  $("#gh-copy-log").addEventListener("click", async () => {
    const text = logLines.map((l) => `[${new Date(l.created_at).toISOString()}] ${l.level.toUpperCase()} ${l.message}`).join("\n");
    try { await navigator.clipboard.writeText(text); showNotice("Log copied."); } catch { showNotice("Could not copy the log.", true); }
  });
  window.addEventListener("lv:tab", (event) => {
    ghVisible = event.detail.tab === "github";
    if (ghVisible) { lastLibraryLoad = 0; lastPlanLoad = 0; lastJobLoad = 0; tick(); }
  });

  async function safe(task) {
    try { await task(); } catch (error) { if (error.message !== "Please log in") showNotice(error.message, true); }
  }
  async function tick() {
    if (busy || document.hidden || dashboard.classList.contains("hidden")) return;
    busy = true;
    try {
      const now = Date.now();
      if (now - lastJobLoad >= (jobActive ? 3000 : ghVisible ? 15_000 : 60_000)) await safe(loadJob);
      if (ghVisible && now - lastLibraryLoad >= 30_000) await safe(loadLibrary);
      if (ghVisible && now - lastPlanLoad >= 60_000) await safe(loadPlan);
    } finally { busy = false; }
  }
  window.setInterval(tick, 2000);
  tick();
})();
