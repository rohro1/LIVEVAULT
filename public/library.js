(() => {
  "use strict";
  const dashboard = document.querySelector("#dashboard");
  const recordingsBody = document.querySelector("#recordings");
  const anchor = recordingsBody ? recordingsBody.closest("section") : null;
  if (!dashboard || !anchor) return;

  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = "/library.css";
  document.head.append(stylesheet);

  anchor.insertAdjacentHTML("beforebegin", `
    <section class="panel" id="gh-library">
      <div class="section-title">
        <div>
          <h2>GitHub video library</h2>
          <p>Recordings stored in GitHub releases, 15 at a time. Combine column
            filters, search all fields, and sort by start or upload date. Durations
            are copied from the matching Drive entry when one exists.</p>
        </div>
        <div class="row-actions">
          <button id="gh-toggle-log" class="secondary" type="button" aria-expanded="false">View transfer log</button>
          <button id="gh-refresh" class="secondary" type="button">Refresh library</button>
        </div>
      </div>
      <div id="gh-transfer" class="gh-transfer">
        <div class="gh-transfer-track"><div id="gh-transfer-fill" class="gh-transfer-fill"></div></div>
        <p id="gh-transfer-label" class="gh-transfer-label">Loading transfer status...</p>
      </div>
      <pre id="gh-log" class="diagnostic-log hidden" role="log" aria-live="polite" aria-label="Drive to GitHub transfer log"></pre>
      <p id="gh-notice" class="gh-notice" role="status" aria-live="polite"></p>
      <form id="gh-filter-form" class="recording-toolbar">
        <label>
          Search all columns
          <input name="search" data-library-filter type="search" maxlength="100" placeholder="Search recordings">
        </label>
        <label>
          Sort by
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
          <table>
            <thead>
              <tr>
                <th>Account</th>
                <th>Started (New York)</th>
                <th>Uploaded (New York)</th>
                <th>Part</th>
                <th>Size</th>
                <th>GitHub file</th>
                <th>Duration</th>
                <th>Actions</th>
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
    </section>`);

  const $ = (selector) => document.querySelector(selector);
  const body = $("#gh-recordings");
  const notice = $("#gh-notice");
  const countOutput = $("#gh-count");
  const pageLabel = $("#gh-page");
  const pagination = $("#gh-pagination");
  const accountFilter = $("#gh-filter-account");
  const toggleLog = $("#gh-toggle-log");
  const refreshButton = $("#gh-refresh");
  const logBox = $("#gh-log");
  const fill = $("#gh-transfer-fill");
  const label = $("#gh-transfer-label");
  const filters = [...document.querySelectorAll("[data-library-filter]")];

  let pageState = { page: 1, pages: 0, total: 0 };
  let requestId = 0;
  let filterTimer = null;
  let logOpen = false;
  let runActive = false;
  let syncing = false;
  let lastAutoSync = 0;
  let lastLibraryLoad = 0;
  let lastTransferLoad = 0;

  function showNotice(message, error = false) {
    notice.textContent = message;
    notice.classList.toggle("error", error);
  }

  async function api(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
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
      return url.protocol === "https:" &&
        (host === "github.com" || host.endsWith(".github.com") || host.endsWith(".githubusercontent.com"))
        ? url.toString() : "";
    } catch {
      return "";
    }
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes)) return "—";
    const units = ["B", "KB", "MB", "GB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
    return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
  }

  function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return "Unavailable";
    const total = Math.round(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const rest = total % 60;
    return hours ? `${hours}h ${minutes}m ${rest}s` : minutes ? `${minutes}m ${rest}s` : `${rest}s`;
  }

  function formatUploadedTime(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "—";
    return date.toLocaleString([], {
      year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit", second: "2-digit",
      timeZone: "America/New_York",
    });
  }

  function link(text, href) {
    const safe = safeUrl(href);
    if (!safe) return document.createTextNode(text);
    const anchorElement = document.createElement("a");
    anchorElement.href = safe;
    anchorElement.target = "_blank";
    anchorElement.rel = "noopener noreferrer";
    anchorElement.textContent = text;
    return anchorElement;
  }

  function libraryUrl() {
    const params = new URLSearchParams({
      page: String(pageState.page),
      sort: filters.find((filter) => filter.name === "sort").value,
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
    const selected = accountFilter.value;
    accountFilter.replaceChildren(new Option("All accounts", ""));
    for (const username of data.usernames) accountFilter.add(new Option(username, username));
    accountFilter.value = data.usernames.includes(selected) ? selected : "";

    if (!data.recordings.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 8;
      cell.className = "empty-state";
      cell.textContent = data.total
        ? "No recordings match these filters."
        : data.synced_at ? "No videos found in GitHub releases yet." : "Library has not been synced yet.";
      row.append(cell);
      body.append(row);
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
      partCell.append(link(`part${String(recording.part_number).padStart(3, "0")}`, recording.release_url));
      row.append(partCell);
      const sizeCell = document.createElement("td");
      sizeCell.textContent = formatBytes(recording.file_size);
      row.append(sizeCell);
      const fileCell = document.createElement("td");
      fileCell.append(link("Open", recording.download_url));
      row.append(fileCell);
      const durationCell = document.createElement("td");
      durationCell.textContent = formatDuration(recording.duration_seconds);
      if (durationCell.textContent === "Unavailable") {
        durationCell.title = "No matching Drive entry with a known duration.";
      }
      row.append(durationCell);
      const actionsCell = document.createElement("td");
      actionsCell.append(link("View release", recording.release_url));
      row.append(actionsCell);
      body.append(row);
    }
    const first = data.total ? (data.page - 1) * data.page_size + 1 : 0;
    const last = Math.min(data.page * data.page_size, data.total);
    countOutput.textContent = data.total ? `Showing ${first}–${last} of ${data.total}` : "0 recordings";
    pageLabel.textContent = `Page ${data.page} of ${Math.max(1, data.pages)}`;
    for (const button of pagination.querySelectorAll("button[data-gh-page-action]")) {
      const action = button.dataset.ghPageAction;
      button.disabled = action === "first" || action === "previous"
        ? data.page <= 1 : data.page >= data.pages;
    }
    if (data.truncated) {
      showNotice("Library sync hit its request budget; the newest releases are shown. Press Refresh library to continue.", true);
    }
  }

  async function syncLibrary(manual = false) {
    if (syncing) return null;
    syncing = true;
    refreshButton.disabled = true;
    try {
      const result = await api("/api/gh/library/sync", { method: "POST", body: "{}" });
      if (manual) {
        showNotice(result.skipped
          ? "Library was synced moments ago."
          : `Library synced: ${result.assets} video(s) across ${result.releases} release(s).`);
      }
      return result;
    } catch (error) {
      showNotice(`Library sync failed: ${error.message}`, true);
      return null;
    } finally {
      syncing = false;
      refreshButton.disabled = false;
    }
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
        const refreshed = await api(libraryUrl());
        if (id === requestId) renderLibrary(refreshed);
      }
    }
  }

  async function refreshLibrary() {
    try { await loadLibrary(); } catch (error) { showNotice(error.message, true); }
  }

  function logClass(line) {
    if (/failed|error|##\[error\]/i.test(line)) return "error";
    if (/^WARNING:|not visible|skipped/i.test(line)) return "warn";
    if (/complete|transferred|verified/i.test(line)) return "ok";
    return "";
  }

  function renderTransfers(data) {
    const run = data.run;
    const total = data.library.dashboard_total;
    const matched = data.library.matched;
    const percent = total ? Math.min(100, Math.round((matched / total) * 100)) : 0;
    runActive = Boolean(run && run.status !== "completed");
    const failed = Boolean(run && run.status === "completed" && run.conclusion === "failure");
    fill.style.width = `${runActive ? Math.max(percent, 4) : percent}%`;
    fill.className = `gh-transfer-fill${runActive ? " running" : failed ? " failed" : ""}`;

    const parts = [];
    parts.push(total
      ? `${matched} of ${total} dashboard recordings are in the GitHub library (${percent}%)`
      : `${data.library.in_library} video(s) in the GitHub library`);
    if (run) {
      const when = new Date(run.updated_at || run.created_at).toLocaleString([], {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
        timeZone: "America/New_York",
      });
      parts.push(runActive
        ? `Drive task running (${run.status})`
        : `Last Drive task: ${run.conclusion || "unknown"} at ${when} ET`);
    }
    const last = data.last_transfer;
    if (last) {
      const stats = last.stats;
      const bits = [`last transfer batch moved ${stats.transferred} file(s) (${formatBytes(stats.bytes)})`];
      if (stats.skipped_missing) bits.push(`${stats.skipped_missing} not visible in Drive`);
      if (stats.has_more === true) bits.push("more batches pending");
      if (stats.has_more === false) bits.push("no more batches");
      parts.push(bits.join(", "));
    }
    if (data.note && !logOpen) parts.push(data.note);
    label.textContent = parts.join(" · ");

    if (logOpen) {
      logBox.replaceChildren();
      const header = data.note ? [data.note] : [];
      for (const text of header) {
        const div = document.createElement("div");
        div.className = "warn";
        div.textContent = text;
        logBox.append(div);
      }
      if (!data.lines.length && !header.length) {
        const div = document.createElement("div");
        div.textContent = "No transfer activity found yet.";
        logBox.append(div);
      }
      for (const line of data.lines) {
        const div = document.createElement("div");
        div.className = logClass(line);
        div.textContent = line;
        logBox.append(div);
      }
      if (run && safeUrl(run.url)) {
        const div = document.createElement("div");
        div.append(link("Open this run on GitHub", run.url));
        logBox.append(div);
      }
      logBox.scrollTop = logBox.scrollHeight;
    }
  }

  async function loadTransfers() {
    const data = await api(`/api/gh/transfers${logOpen ? "?log=1" : ""}`);
    renderTransfers(data);
    lastTransferLoad = Date.now();
  }

  for (const filter of filters) {
    const eventName = filter.type === "search" || filter.type === "number" ? "input" : "change";
    filter.addEventListener(eventName, () => {
      pageState.page = 1;
      if (eventName === "input") {
        clearTimeout(filterTimer);
        filterTimer = setTimeout(refreshLibrary, 250);
      } else {
        refreshLibrary();
      }
    });
  }
  $("#gh-filter-form").addEventListener("submit", (event) => event.preventDefault());
  $("#gh-clear-filters").addEventListener("click", () => {
    for (const filter of filters) filter.value = filter.name === "sort" ? "uploaded_desc" : "";
    pageState.page = 1;
    refreshLibrary();
  });
  pagination.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-gh-page-action]");
    if (!button || button.disabled) return;
    const lastPage = Math.max(1, pageState.pages);
    pageState.page = {
      first: 1,
      previous: pageState.page - 1,
      next: pageState.page + 1,
      last: lastPage,
    }[button.dataset.ghPageAction];
    refreshLibrary();
  });
  toggleLog.addEventListener("click", async () => {
    logOpen = !logOpen;
    logBox.classList.toggle("hidden", !logOpen);
    toggleLog.setAttribute("aria-expanded", String(logOpen));
    toggleLog.textContent = logOpen ? "Hide transfer log" : "View transfer log";
    if (logOpen) {
      logBox.textContent = "Loading transfer log...";
      try { await loadTransfers(); } catch (error) { logBox.textContent = error.message; }
    }
  });
  refreshButton.addEventListener("click", async () => {
    showNotice("Syncing GitHub releases...");
    await syncLibrary(true);
    await refreshLibrary();
    try { await loadTransfers(); } catch (error) { showNotice(error.message, true); }
  });

  async function tick() {
    if (dashboard.classList.contains("hidden")) return;
    const now = Date.now();
    try {
      if (now - lastLibraryLoad >= 30_000) await loadLibrary();
      if (now - lastTransferLoad >= (logOpen || runActive ? 10_000 : 30_000)) await loadTransfers();
    } catch (error) {
      if (error.message !== "Please log in") showNotice(error.message, true);
    }
  }
  window.setInterval(tick, 5_000);
  tick();
})();
