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

  // ----- viewer: one continuous player across all parts -----
  const viewer = el("dialog", "player-dialog full-viewer");
  viewer.id = "full-live-viewer";
  const vHead = el("div", "player-header");
  const vText = el("div");
  const vTitle = el("h2", "", "Full live");
  const vMeta = el("p", "");
  vText.append(vTitle, vMeta);
  const vClose = el("button", "secondary", "Close");
  vClose.type = "button";
  vClose.id = "full-live-close";
  vHead.append(vText, vClose);

  const stage = el("div", "fv-stage");
  stage.tabIndex = -1;
  function makeVideo(id) {
    const v = document.createElement("video");
    if (id) v.id = id;
    v.className = "fv-video";
    v.preload = "auto";
    v.setAttribute("playsinline", "");
    v.setAttribute("controlsList", "nodownload");
    v.setAttribute("disablePictureInPicture", "");
    v.addEventListener("contextmenu", (event) => event.preventDefault());
    return v;
  }
  let active = makeVideo("full-live-video");
  let standby = makeVideo("");
  standby.classList.add("fv-hidden");
  const bufferNote = el("div", "fv-status hidden", "Buffering…");

  const controls = el("div", "fv-controls");
  const seekWrap = el("div", "fv-seek");
  const ticks = el("div", "fv-ticks");
  const seek = document.createElement("input");
  seek.type = "range";
  seek.min = "0";
  seek.max = "1";
  seek.step = "1";
  seek.value = "0";
  seek.setAttribute("aria-label", "Seek");
  seekWrap.append(ticks, seek);
  const bar = el("div", "fv-row");
  const mk = (label, title) => {
    const b = el("button", "secondary fv-btn", label);
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    return b;
  };
  const playBtn = mk("▶", "Play / pause (space)");
  const prevPart = mk("⏮", "Previous part");
  const back = mk("↺ 10", "Back 10 seconds");
  const fwd = mk("10 ↻", "Forward 10 seconds");
  const nextPart = mk("⏭", "Next part");
  const timeLabel = el("span", "fv-time", "0:00 / 0:00");
  const spacer = el("span", "fv-spacer");
  const partLabel = el("span", "fv-part", "");
  const speed = document.createElement("select");
  speed.className = "fv-speed";
  speed.setAttribute("aria-label", "Playback speed");
  for (const r of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
    const o = document.createElement("option");
    o.value = String(r);
    o.textContent = `${r}×`;
    speed.append(o);
  }
  speed.value = "1";
  const muteBtn = mk("🔊", "Mute (m)");
  const volume = document.createElement("input");
  volume.type = "range";
  volume.min = "0";
  volume.max = "1";
  volume.step = "0.05";
  volume.value = "1";
  volume.className = "fv-volume";
  volume.setAttribute("aria-label", "Volume");
  const fsBtn = mk("⛶", "Fullscreen (f)");
  bar.append(playBtn, prevPart, back, fwd, nextPart, timeLabel, spacer, partLabel, speed, muteBtn, volume, fsBtn);
  controls.append(seekWrap, bar);
  const vError = el("p", "player-error hidden");
  vError.setAttribute("role", "alert");
  stage.append(active, standby, bufferNote, controls);
  viewer.append(vHead, stage, vError);
  document.body.append(viewer);

  let items = [];
  let durs = [];
  let offs = [];
  let total = 0;
  let index = 0;
  let scrubbing = false;
  let prefetched = -1;
  let token = 0;
  let rate = 1;
  let muted = false;
  let idleTimer = null;

  const srcFor = (i) => `/api/recordings/${encodeURIComponent(items[i].id)}/stream`;
  function fmt(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const p = (n) => String(n).padStart(2, "0");
    return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
  }
  function position() {
    return (offs[index] || 0) + (Number(active.currentTime) || 0);
  }
  function updateUi() {
    const t = position();
    if (!scrubbing) seek.value = String(Math.min(Math.floor(t), Number(seek.max)));
    timeLabel.textContent = `${fmt(scrubbing ? Number(seek.value) : t)} / ${fmt(total)}`;
    partLabel.textContent = items.length > 1 ? `Part ${index + 1}/${items.length}` : "";
    playBtn.textContent = active.paused ? "▶" : "❚❚";
    prevPart.disabled = index <= 0;
    nextPart.disabled = index >= items.length - 1;
  }
  function recompute() {
    offs = [];
    total = 0;
    for (const d of durs) { offs.push(total); total += d; }
    seek.max = String(Math.max(1, Math.floor(total)));
    ticks.replaceChildren();
    if (total > 0) {
      for (let i = 1; i < offs.length; i++) {
        const tick = document.createElement("i");
        tick.style.left = `${(offs[i] / total) * 100}%`;
        ticks.append(tick);
      }
    }
    updateUi();
  }
  function locate(t) {
    const clamped = Math.min(Math.max(0, t), Math.max(0, total - 0.25));
    let i = 0;
    for (let k = 0; k < offs.length; k++) if (offs[k] <= clamped) i = k;
    return { i, at: clamped - offs[i] };
  }
  function applyMedia(v) {
    v.volume = Number(volume.value);
    v.muted = muted;
    v.defaultPlaybackRate = rate;
    v.playbackRate = rate;
  }
  function startPlay(v) {
    const p = v.play();
    if (p && p.catch) p.catch(() => {});
  }
  function setSource(v, i) {
    v.dataset.part = String(i);
    v.setAttribute("src", srcFor(i));
    applyMedia(v);
  }
  function clearVideo(v) {
    try { v.pause(); } catch {}
    v.removeAttribute("src");
    delete v.dataset.part;
    try { v.load(); } catch {}
  }
  function swap() {
    const old = active;
    active = standby;
    standby = old;
    active.classList.remove("fv-hidden");
    standby.classList.add("fv-hidden");
    try { old.pause(); } catch {}
  }
  function loadPart(i, at, play) {
    index = i;
    prefetched = -1;
    const mine = ++token;
    vError.classList.add("hidden");
    bufferNote.classList.remove("hidden");
    if (standby.dataset.part === String(i) && standby.getAttribute("src")) {
      swap();
      applyMedia(active);
    } else {
      setSource(active, i);
    }
    if (standby.dataset.part !== String(i + 1)) clearVideo(standby);
    const v = active;
    const apply = () => {
      if (mine !== token || v !== active) return;
      if (at > 0) { try { v.currentTime = at; } catch {} }
      if (play) startPlay(v);
      updateUi();
    };
    if (v.readyState >= 1) apply();
    else v.addEventListener("loadedmetadata", apply, { once: true });
    updateUi();
  }
  function seekTo(t, forcePlay) {
    const wasPlaying = forcePlay === undefined ? !active.paused : forcePlay;
    const { i, at } = locate(t);
    if (i === index && active.getAttribute("src")) {
      try { active.currentTime = at; } catch {}
      updateUi();
    } else {
      loadPart(i, at, wasPlaying);
    }
  }
  function maybePrefetch() {
    if (index >= items.length - 1 || prefetched === index) return;
    const d = Number(active.duration);
    if (!Number.isFinite(d) || d - active.currentTime > 45) return;
    prefetched = index;
    if (standby.dataset.part !== String(index + 1)) setSource(standby, index + 1);
    standby.classList.add("fv-hidden");
  }
  function togglePlay() {
    if (!active.getAttribute("src")) return;
    if (active.paused) startPlay(active);
    else active.pause();
  }
  async function showError() {
    const src = active.getAttribute("src");
    let message = "This part could not be played. Your browser may not support its video format.";
    try {
      const probe = await fetch(src, { credentials: "same-origin", headers: { Range: "bytes=0-0" } });
      if (!probe.ok) {
        const body = await probe.json().catch(() => ({}));
        message = body.error || `Playback failed (${probe.status})`;
      }
    } catch {
      message = "Could not reach the server.";
    }
    vError.textContent = message + (items.length > 1 ? " Use ⏭ to skip to the next part." : "");
    vError.classList.remove("hidden");
  }

  for (const v of [active, standby]) {
    v.addEventListener("timeupdate", () => { if (v === active) { updateUi(); maybePrefetch(); } });
    v.addEventListener("play", () => { if (v === active) updateUi(); });
    v.addEventListener("pause", () => { if (v === active) updateUi(); });
    v.addEventListener("ended", () => {
      if (v !== active) return;
      if (index < items.length - 1) loadPart(index + 1, 0, true);
      else updateUi();
    });
    v.addEventListener("loadedmetadata", () => {
      if (v !== active) return;
      const real = Number(v.duration);
      if (Number.isFinite(real) && real > 0 && Math.abs((durs[index] || 0) - real) > 1) {
        durs[index] = real;
        recompute();
      }
    });
    v.addEventListener("waiting", () => { if (v === active) bufferNote.classList.remove("hidden"); });
    for (const name of ["playing", "canplay"]) {
      v.addEventListener(name, () => { if (v === active) bufferNote.classList.add("hidden"); });
    }
    v.addEventListener("error", () => { if (v === active && v.getAttribute("src")) showError(); });
    v.addEventListener("click", () => { if (v === active) togglePlay(); });
    v.addEventListener("dblclick", () => { if (v === active) toggleFullscreen(); });
  }

  const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  function toggleFullscreen() {
    if (fsElement()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) exit.call(document);
      return;
    }
    const request = stage.requestFullscreen || stage.webkitRequestFullscreen;
    if (request) {
      const p = request.call(stage);
      if (p && p.catch) p.catch(() => {});
    } else if (active.webkitEnterFullscreen) {
      active.webkitEnterFullscreen();
    }
  }
  function wake() {
    stage.classList.remove("fv-idle");
    clearTimeout(idleTimer);
    if (fsElement() === stage) {
      idleTimer = setTimeout(() => { if (!active.paused) stage.classList.add("fv-idle"); }, 3000);
    }
  }
  function onFullscreenChange() {
    stage.classList.toggle("fv-full", fsElement() === stage);
    wake();
  }
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);
  stage.addEventListener("mousemove", wake);
  stage.addEventListener("touchstart", wake, { passive: true });

  playBtn.addEventListener("click", togglePlay);
  back.addEventListener("click", () => seekTo(position() - 10));
  fwd.addEventListener("click", () => seekTo(position() + 10));
  prevPart.addEventListener("click", () => { if (index > 0) loadPart(index - 1, 0, !active.paused); });
  nextPart.addEventListener("click", () => { if (index < items.length - 1) loadPart(index + 1, 0, !active.paused); });
  seek.addEventListener("input", () => { scrubbing = true; updateUi(); });
  seek.addEventListener("change", () => { scrubbing = false; seekTo(Number(seek.value)); });
  speed.addEventListener("change", () => {
    rate = Number(speed.value) || 1;
    applyMedia(active);
    applyMedia(standby);
  });
  muteBtn.addEventListener("click", () => {
    muted = !muted;
    muteBtn.textContent = muted ? "🔇" : "🔊";
    applyMedia(active);
    applyMedia(standby);
  });
  volume.addEventListener("input", () => {
    if (Number(volume.value) > 0 && muted) {
      muted = false;
      muteBtn.textContent = "🔊";
    }
    applyMedia(active);
    applyMedia(standby);
  });
  fsBtn.addEventListener("click", toggleFullscreen);
  controls.addEventListener("click", (event) => {
    if (event.target.closest("button")) stage.focus({ preventScroll: true });
  });
  viewer.addEventListener("keydown", (event) => {
    const tag = event.target && event.target.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "BUTTON") return;
    const key = event.key;
    if (key === " " || key === "k") togglePlay();
    else if (key === "ArrowLeft") seekTo(position() - 10);
    else if (key === "ArrowRight") seekTo(position() + 10);
    else if (key === "f") toggleFullscreen();
    else if (key === "m") muteBtn.click();
    else return;
    event.preventDefault();
  });

  function openViewer(title, meta, list) {
    items = list.filter((entry) => entry && entry.id);
    if (!items.length) return;
    if (liveDialog && liveDialog.hasAttribute("open")) liveDialog.close();
    durs = items.map((entry) => (Number(entry.duration) > 0 ? Number(entry.duration) : 0));
    vTitle.textContent = title;
    vMeta.textContent = meta;
    vError.classList.add("hidden");
    clearVideo(standby);
    clearVideo(active);
    index = 0;
    prefetched = -1;
    const multi = items.length > 1;
    prevPart.classList.toggle("hidden", !multi);
    nextPart.classList.toggle("hidden", !multi);
    recompute();
    if (!viewer.hasAttribute("open")) viewer.showModal();
    stage.focus({ preventScroll: true });
    loadPart(0, 0, true);
  }
  vClose.addEventListener("click", () => viewer.close());
  viewer.addEventListener("click", (event) => { if (event.target === viewer) viewer.close(); });
  viewer.addEventListener("close", () => {
    token += 1;
    clearTimeout(idleTimer);
    if (fsElement()) {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      try { if (exit) exit.call(document); } catch {}
    }
    clearVideo(active);
    clearVideo(standby);
  });

  function sessionAction(action, key) {
    const s = sessions.find((item) => keyOf(item) === key);
    if (!s) return null;
    const meta = `@${s.username} · started ${fmtStart(s.started_at)} ET`;
    if (action === "view") {
      openViewer(`@${s.username} · today's live`, `${meta} · ${fmtDuration(s.total_duration)}`,
        s.parts.map((part) => ({ id: part.drive_id, duration: part.duration_seconds })));
    } else if (action === "play-full" && s.full) {
      openViewer(s.full.filename, `${meta} · ${fmtDuration(s.full.duration_seconds)}`, [{ id: s.full.drive_id, duration: s.full.duration_seconds }]);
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
