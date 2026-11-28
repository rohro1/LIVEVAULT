(() => {
  "use strict";
  const list = document.querySelector("#accounts");
  const dialog = document.querySelector("#live-dialog");
  const video = document.querySelector("#live-video");
  const title = document.querySelector("#live-title");
  const statusLine = document.querySelector("#live-status");
  const errorLine = document.querySelector("#live-error");
  const closeButton = document.querySelector("#live-close");
  if (!list || !dialog || !video || !title || !statusLine || !errorLine || !closeButton) return;

  let player = null;
  let sessionId = 0;
  let decorateTimer = null;
  let currentUsername = null;

  // Build the quality selector inside the existing live dialog.
  const qualitySelect = document.createElement("select");
  qualitySelect.id = "live-quality";
  qualitySelect.setAttribute("aria-label", "Live video quality");
  qualitySelect.style.cssText =
    "display:block;margin:10px 0;padding:8px 12px;border-radius:6px;" +
    "background:#222;color:#fff;border:1px solid #666;";

  for (const [value, label] of [
    ["auto", "Auto"],
    ["360p", "360p"],
    ["480p", "480p"],
    ["720p", "720p"],
    ["1080p", "1080p"],
  ]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    qualitySelect.appendChild(option);
  }

  // Select the default only after all options exist.
  qualitySelect.value = "720p";

  video.parentNode.insertBefore(qualitySelect, video);

  function setError(message) {
    errorLine.textContent = message;
    errorLine.classList.toggle("hidden", !message);
  }

  function destroyPlayer() {
    if (player) {
      const old = player;
      player = null;
      for (const step of ["pause", "unload", "detachMediaElement", "destroy"]) {
        try { old[step](); } catch {}
      }
    }
    video.removeAttribute("src");
    try { video.load(); } catch {}
  }

  async function explain(url, id) {
    let message = "The stream ended, or your browser could not play it.";
    const controller = new AbortController();
    try {
      const probe = await fetch(url, { credentials: "same-origin", signal: controller.signal });
      if (probe.status === 401) {
        message = "Your session expired. Reload the page and sign in again.";
      } else if (!probe.ok) {
        const body = await probe.json().catch(() => ({}));
        message = body.error || `Live video failed (HTTP ${probe.status})`;
      }
    } catch {
      message = "Could not reach the server.";
    } finally {
      controller.abort();
    }
    if (id === sessionId) {
      statusLine.textContent = "";
      setError(message);
    }
  }

  function start(username, quality = qualitySelect.value) {
    currentUsername = username;
    const id = ++sessionId;
    destroyPlayer();
    setError("");
    title.textContent = `@${username} · LIVE`;
    statusLine.textContent = "Connecting…";
    const lib = window.mpegts;
    if (!lib || !lib.getFeatureList || !lib.getFeatureList().mseLivePlayback) {
      statusLine.textContent = "";
      setError("This browser cannot play live video here.");
      return;
    }
    const url = `${location.origin}/api/live/${encodeURIComponent(username)}/stream?quality=${encodeURIComponent(quality)}`;
    statusLine.textContent = `Connecting · ${qualitySelect.selectedOptions[0].textContent}…`;
    let failed = false;
    const fail = () => {
      if (failed || id !== sessionId) return;
      failed = true;
      explain(url, id);
    };
    try {
      player = lib.createPlayer(
        { type: "flv", isLive: true, url },
        {
          enableWorker: false,
          lazyLoad: false,
          autoCleanupSourceBuffer: true,
          liveBufferLatencyChasing: true,
          liveBufferLatencyMaxLatency: 3,
          liveBufferLatencyMinRemain: 0.5,
        },
      );
      player.on(lib.Events.ERROR, fail);
      player.on(lib.Events.LOADING_COMPLETE, fail);
      player.attachMediaElement(video);
      player.load();
      const started = video.play();
      if (started && started.catch) started.catch(() => {});
    } catch {
      fail();
    }
  }

  function decorate() {
    for (const row of list.querySelectorAll("li")) {
      const actions = row.querySelector(".row-actions");
      if (!actions) continue;
      const existing = actions.querySelector("[data-live-watch]");
      if (!row.querySelector(".status-pill.online")) {
        if (existing) existing.remove();
        continue;
      }
      if (existing) continue;
      const link = row.querySelector("a");
      const username = link ? link.textContent.trim().toLowerCase() : "";
      if (!username) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "watch-live";
      button.dataset.liveWatch = "";
      button.dataset.username = username;
      button.textContent = "● Watch live";
      actions.prepend(button);
    }
  }

  function schedule() {
    clearTimeout(decorateTimer);
    decorateTimer = setTimeout(decorate, 50);
  }

  list.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-live-watch]");
    if (!button) return;
    if (!dialog.hasAttribute("open")) dialog.showModal();
    start(button.dataset.username, qualitySelect.value);
  });

  qualitySelect.addEventListener("change", () => {
    if (currentUsername && dialog.hasAttribute("open")) {
      start(currentUsername, qualitySelect.value);
    }
  });

  video.addEventListener("playing", () => {
    statusLine.textContent = `Live · ${qualitySelect.selectedOptions[0].textContent}`;
  });
  video.addEventListener("contextmenu", (event) => event.preventDefault());
  closeButton.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener("close", () => {
    sessionId += 1;
    currentUsername = null;
    destroyPlayer();
    statusLine.textContent = "";
  });
  window.addEventListener("pagehide", destroyPlayer);

  new MutationObserver(schedule).observe(list, { childList: true, subtree: true });
  decorate();
})();
