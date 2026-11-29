(() => {
  "use strict";
  const dashboard = document.querySelector("#dashboard");
  const recordingsBody = document.querySelector("#recordings");
  const liveDialog = document.querySelector("#live-dialog");
  const liveTitle = document.querySelector("#live-title");
  if (!dashboard || !recordingsBody) return;
  const anchor = recordingsBody.closest("section");
  if (!anchor) return;

  const FULL_SUFFIX = " - Full.mp4";
  let sessions = [];

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(label, action, key, className = "secondary") {
    const node = el("button", className, label);
    node.type = "button";
    node.dataset.fullAction = action;
    node.dataset.key = key;
    return node;
  }
  function fmtDuration(seconds) {
    const total = Math.round(Number(seconds) || 0);
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60);
    return h ? `${h}h ${m}m` : `${m}m`;
  }
  function fmtStart(stamp) {
    return /^\d{8}_\d{6}$/.test(stamp) ? `${stamp.slice(9, 11)}:${stamp.slice(11, 13)}` : stamp;
  }
  function fmtExpiry(iso) {
    const ms = Date.parse(iso) - Date.now();
    if (!(ms > 0)) return "expiring now";
    return `${Math.floor(ms / 3600000)}h ${Math.floor((ms % 3600000) / 60000)}m left`;
  }
  const keyOf = (s) => `${s.username}|${s.started_at}`;

  async function call(path, options = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers: options.body ? { "Content-Type": "application/json" } : {},
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(result.error || `Request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return result;
  }

  // ----- panel -----
  const section = el("section", "panel");
  section.id = "full-live-panel";
  const head = el("div", "section-title");
  const headText = el("div");
  headText.append(
    el("h2", "", "Full live today"),
    el("p", "", "Today's lives per account. Upload full joins every part into one file labeled “- Full”, which is removed automatically 24 hours after it is created."),
  );
  const refreshButton = el("button", "secondary", "Refresh");
  refreshButton.type = "button";
  refreshButton.id = "full-live-refresh";
  head.append(headText, refreshButton);
  const statusLine = el("p", "full-live-status");
  statusLine.setAttribute("role", "status");
  const list = el("ul", "full-live-list");
  list.id = "full-live-list";
  section.append(head, statusLine, list);
  anchor.before(section);

  function setStatus(message, error = false) {
    statusLine.textContent = message;
    statusLine.classList.toggle("error", error);
  }

  function renderList() {
    list.replaceChildren();
    if (!sessions.length) {
      list.append(el("li", "empty-state", "No lives recorded yet today."));
    }
    for (const s of sessions) {
      const key = keyOf(s);
      const li = el("li", "full-live-item");
      li.dataset.session = "";
      const info = el("div", "full-live-info");
      info.append(
        el("strong", "", `@${s.username}`),
        el("small", "", `Started ${fmtStart(s.started_at)} ET · ${s.parts.length} part${s.parts.length === 1 ? "" : "s"} · ${fmtDuration(s.total_duration)}`),
      );
      if (s.full) {
        info.append(el("small", "full-live-expiry",
          `Full file ready · ${fmtDuration(s.full.duration_seconds)} · ${fmtExpiry(s.full.expires_at)}`));
      }
      if (s.building) info.append(el("small", "full-live-expiry", "Building full file…"));
      const actions = el("div", "row-actions");
      actions.append(button("▶ View parts", "view", key));
      if (s.full) actions.append(button("▶ Full file", "play-full", key));
      const upload = button(s.full ? "Rebuild full" : "Upload full", "upload", key);
      upload.disabled = Boolean(s.building);
      actions.append(upload);
      li.append(info, actions);
      list.append(li);
    }
    renderLiveList();
  }

  async function refresh() {
    try {
      const data = await call("/api/full-live");
      sessions = data.sessions || [];
      renderList();
    } catch (error) {
      if (error.status !== 401) setStatus(error.message, true);
    }
  }

  // ----- viewer -----
  const viewer = el("dialog", "player-dialog");
  viewer.id = "full-live-viewer";
  const vHead = el("div", "player-header");
  const vText = el("div");
  const vTitle = el("h2", "", "Full live");
  const vMeta = el("p", "");
  vText.append(vTitle, vMeta);
  const vClose = el("button", "secondary", "Close");
  vClose.type = "button";
  vHead.append(vText, vClose);
  const video = document.createElement("video");
  video.id = "full-live-video";
  video.controls = true;
  video.setAttribute("controlsList", "nodownload");
  video.setAttribute("disablePictureInPicture", "");
  video.setAttribute("playsinline", "");
  const nav = el("div", "full-live-nav");
  const prev = el("button", "secondary", "◀ Previous");
  const next = el("button", "secondary", "Next ▶");
  prev.type = next.type = "button";
  const navLabel = el("span", "", "");
  nav.append(prev, navLabel, next);
  const vError = el("p", "player-error hidden");
  vError.setAttribute("role", "alert");
  viewer.append(vHead, video, nav, vError);
  document.body.append(viewer);

  let queue = [];
  let index = 0;
  function load(i) {
    if (i < 0 || i >= queue.length) return;
    index = i;
    vError.classList.add("hidden");
    navLabel.textContent = queue.length > 1 ? `Part ${i + 1} of ${queue.length}` : "";
    prev.disabled = i === 0;
    next.disabled = i >= queue.length - 1;
    video.setAttribute("src", `/api/recordings/${encodeURIComponent(queue[i])}/stream`);
    const started = video.play();
    if (started && started.catch) started.catch(() => {});
  }
  function openViewer(title, meta, ids) {
    if (liveDialog && liveDialog.hasAttribute("open")) liveDialog.close();
    queue = ids;
    vTitle.textContent = title;
    vMeta.textContent = meta;
    nav.classList.toggle("hidden", ids.length < 2);
    if (!viewer.hasAttribute("open")) viewer.showModal();
    load(0);
  }
  prev.addEventListener("click", () => load(index - 1));
  next.addEventListener("click", () => load(index + 1));
  video.addEventListener("ended", () => { if (index < queue.length - 1) load(index + 1); });
  video.addEventListener("error", () => {
    if (!video.getAttribute("src")) return;
    vError.textContent = "This part could not be played. It may have been deleted, or your browser cannot decode it.";
    vError.classList.remove("hidden");
  });
  video.addEventListener("contextmenu", (event) => event.preventDefault());
  vClose.addEventListener("click", () => viewer.close());
  viewer.addEventListener("click", (event) => { if (event.target === viewer) viewer.close(); });
  viewer.addEventListener("close", () => {
    video.pause();
    video.removeAttribute("src");
    try { video.load(); } catch {}
  });

  function sessionAction(action, key) {
    const s = sessions.find((item) => keyOf(item) === key);
    if (!s) return null;
    const meta = `@${s.username} · started ${fmtStart(s.started_at)} ET`;
    if (action === "view") {
      openViewer(`@${s.username} · today's live`, `${meta} · ${fmtDuration(s.total_duration)}`,
        s.parts.map((part) => part.drive_id));
    } else if (action === "play-full" && s.full) {
      openViewer(s.full.filename, `${meta} · ${fmtDuration(s.full.duration_seconds)}`, [s.full.drive_id]);
    }
    return s;
  }

  list.addEventListener("click", async (event) => {
    const target = event.target.closest("button[data-full-action]");
    if (!target) return;
    const action = target.dataset.fullAction;
    const s = sessionAction(action, target.dataset.key);
    if (!s || action !== "upload") return;
    if (!window.confirm(`Upload the full live for @${s.username} (${s.parts.length} parts) to Google Drive as one “- Full” file? It is removed automatically after 24 hours.`)) return;
    target.disabled = true;
    try {
      await call("/api/full-live/build", {
        method: "POST",
        body: JSON.stringify({ username: s.username, started_at: s.started_at }),
      });
      setStatus(`Full upload queued for @${s.username}. It appears here and in Recordings when finished.`);
      await refresh();
    } catch (error) {
      setStatus(error.message, true);
      target.disabled = false;
    }
  });
  refreshButton.addEventListener("click", refresh);

  // ----- Watch live pop-up: today's full live for that account -----
  const liveBox = el("div", "full-live-live hidden");
  liveBox.id = "live-full-list";
  if (liveDialog) liveDialog.append(liveBox);
  function renderLiveList() {
    if (!liveDialog || !liveTitle) return;
    const match = /^@([^\s·]+)/.exec(liveTitle.textContent.trim());
    const mine = match ? sessions.filter((s) => s.username === match[1].toLowerCase()) : [];
    liveBox.replaceChildren();
    const visible = liveDialog.hasAttribute("open") && mine.length > 0;
    liveBox.classList.toggle("hidden", !visible);
    if (!visible) return;
    liveBox.append(el("strong", "", "Today's full live"));
    for (const s of mine) {
      const row = el("div", "row-actions");
      row.append(button(`▶ View · ${fmtStart(s.started_at)} ET · ${fmtDuration(s.total_duration)}`, "view", keyOf(s)));
      if (s.full) row.append(button("▶ Full file", "play-full", keyOf(s)));
      liveBox.append(row);
    }
  }
  liveBox.addEventListener("click", (event) => {
    const target = event.target.closest("button[data-full-action]");
    if (target) sessionAction(target.dataset.fullAction, target.dataset.key);
  });
  if (liveDialog) {
    new MutationObserver(renderLiveList).observe(liveDialog, { attributes: true, attributeFilter: ["open"] });
    if (liveTitle) new MutationObserver(renderLiveList).observe(liveTitle, { childList: true, characterData: true, subtree: true });
  }

  // ----- label Full rows in the Recordings table -----
  function relabel() {
    for (const node of recordingsBody.querySelectorAll("button[data-action='play-recording']")) {
      if (node.dataset.fullLabeled || !(node.dataset.filename || "").endsWith(FULL_SUFFIX)) continue;
      node.dataset.fullLabeled = "1";
      node.textContent = "▶ Full";
      node.classList.add("full-badge");
      node.title = "Full live (removed automatically 24 hours after upload)";
    }
  }
  new MutationObserver(relabel).observe(recordingsBody, { childList: true });
  relabel();

  new MutationObserver(() => { if (!dashboard.classList.contains("hidden")) refresh(); })
    .observe(dashboard, { attributes: true, attributeFilter: ["class"] });
  setInterval(() => {
    if (!document.hidden && !dashboard.classList.contains("hidden")) refresh();
  }, 120000);
  refresh();
})();
