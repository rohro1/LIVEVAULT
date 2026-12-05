(() => {
  "use strict";
  const dashboard = document.querySelector("#dashboard");
  if (!dashboard || dashboard.querySelector(".lv-tabs")) return;
  const icon = (paths) => `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
  const tabs = [
    { id: "accounts", label: "Accounts", sections: ["#accounts", "#activity"],
      icon: icon('<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8"/>') },
    { id: "drive", label: "Drive", sections: ["#storage-bar-wrap", "#player-panel", "#recordings"],
      icon: icon('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 14h18"/><path d="M7 17h.01"/>') },
    { id: "github", label: "GitHub", sections: ["#gh-transfer-panel", "#gh-library", "#held-panel"],
      icon: icon('<path d="M12 3v12m0 0l-4-4m4 4l4-4"/><path d="M4 20h16"/>') },
    { id: "system", label: "System", sections: ["#diagnostic-log"],
      icon: icon('<path d="M3 12h4l3-8 4 16 3-8h4"/>') },
  ];

  const nav = document.createElement("nav");
  nav.className = "lv-tabs";
  nav.setAttribute("role", "tablist");
  nav.setAttribute("aria-label", "Dashboard sections");
  const panes = {};
  for (const tab of tabs) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "lv-tab";
    button.dataset.tab = tab.id;
    button.setAttribute("role", "tab");
    button.innerHTML = `${tab.icon}<span>${tab.label}</span>`;
    nav.append(button);
    const pane = document.createElement("div");
    pane.className = "lv-pane";
    pane.dataset.pane = tab.id;
    pane.setAttribute("role", "tabpanel");
    panes[tab.id] = pane;
    for (const selector of tab.sections) {
      const element = document.querySelector(selector);
      const section = element ? element.closest("section") : null;
      if (section) pane.append(section);
    }
  }
  dashboard.prepend(nav);
  for (const tab of tabs) dashboard.append(panes[tab.id]);

  function show(id, user) {
    if (!panes[id]) id = "accounts";
    for (const button of nav.children) button.setAttribute("aria-selected", String(button.dataset.tab === id));
    for (const [key, pane] of Object.entries(panes)) pane.classList.toggle("is-active", key === id);
    try { history.replaceState(null, "", `#${id}`); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent("lv:tab", { detail: { tab: id } }));
    if (user) window.scrollTo({ top: 0 });
  }
  nav.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-tab]");
    if (button) show(button.dataset.tab, true);
  });
  window.addEventListener("hashchange", () => show(location.hash.slice(1), false));
  show(location.hash.slice(1) || "accounts", false);

  // Table helpers: mobile card labels + filter toggle
  for (const id of ["recordings", "gh-recordings", "held-body"]) {
    const body = document.getElementById(id);
    const table = body ? body.closest("table") : null;
    if (!table) continue;
    table.classList.add("lv-table");
    const heads = [...table.querySelectorAll("thead tr:first-child th")].map((th) => th.textContent.trim());
    const label = () => {
      for (const row of body.rows) {
        [...row.cells].forEach((cell, i) => {
          if (!cell.dataset.label && heads[i] && !cell.classList.contains("empty-state")) cell.dataset.label = heads[i];
        });
      }
    };
    label();
    new MutationObserver(label).observe(body, { childList: true });
    const form = table.closest("section").querySelector("form.recording-toolbar");
    if (form) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "secondary lv-filter-toggle";
      toggle.textContent = "Filters";
      toggle.setAttribute("aria-expanded", "false");
      toggle.addEventListener("click", () => {
        const open = table.classList.toggle("filters-open");
        toggle.setAttribute("aria-expanded", String(open));
      });
      form.insertBefore(toggle, form.querySelector("output"));
    }
  }
})();
