(() => {
  "use strict";
  async function bulk(active, button) {
    if (!window.confirm(`${active ? "Resume" : "Pause"} monitoring for ALL tracked accounts?`)) return;
    button.disabled = true;
    const notice = document.querySelector("#notice");
    try {
      const response = await fetch("/api/accounts-bulk", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
      if (typeof loadDashboard === "function") await loadDashboard(true);
      if (notice) { notice.textContent = `${active ? "Resumed" : "Paused"} all accounts (${data.changed} changed).`; notice.classList.remove("error"); }
    } catch (error) {
      if (notice) { notice.textContent = error.message; notice.classList.add("error"); }
    } finally {
      button.disabled = false;
    }
  }
  function mount() {
    const checkAll = document.querySelector("#check-all");
    if (!checkAll || document.querySelector("#pause-all")) return;
    const wrap = document.createElement("div");
    wrap.className = "row-actions";
    checkAll.replaceWith(wrap);
    const pause = Object.assign(document.createElement("button"), { id: "pause-all", type: "button", className: "secondary", textContent: "Pause all" });
    const resume = Object.assign(document.createElement("button"), { id: "resume-all", type: "button", className: "secondary", textContent: "Resume all" });
    pause.addEventListener("click", () => bulk(false, pause));
    resume.addEventListener("click", () => bulk(true, resume));
    wrap.append(checkAll, pause, resume);
  }
  mount();
  setInterval(mount, 2000);
})();
