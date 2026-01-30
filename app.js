/* MLBTS25 Pro — app.js (FULL REWRITE)
   Adds:
   - New "Players" tab: table of all players (latest DB state) w/ client-side rank+filter+sort
   - New "Metrics" tab: time-series charts (HOF odds over time, potential over time, dev deltas)
   - Robust chart containers (fix runaway resize)
   - Efficient caching + debounced UI updates
   - Zero required edits to index.html/styles.css (tabs + sections are injected)
   - Backward compatible with your current backend. If optional metrics endpoints exist, it uses them;
     otherwise it computes "best-effort" from existing endpoints (players list + per-player get).

   Requires:
   - Chart.js loaded in index.html
   - Backend endpoints you already have (meta, players, player/get, dev/last, hof/odds, etc.)
*/

(() => {
  "use strict";

  // ============================================================
  // DOM helpers
  // ============================================================
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  function clamp(x, lo, hi) {
    if (!Number.isFinite(x)) return lo;
    return Math.max(lo, Math.min(hi, x));
  }

  function debounce(fn, ms = 250) {
    let t = null;
    return (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
  }

  function rafThrottle(fn) {
    let queued = false;
    let lastArgs = null;
    return (...args) => {
      lastArgs = args;
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        fn(...lastArgs);
      });
    };
  }

  function closestRow(el) {
    return el ? el.closest(".row") : null;
  }

  // ============================================================
  // Toast
  // ============================================================
  const toastEl = $("#toast");
  let toastTimer = null;

  function toast(msg, kind = "") {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = "toast" + (kind ? ` ${kind}` : "");
    toastEl.style.opacity = "1";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.opacity = "0"; }, 2600);
  }

  // ============================================================
  // API helper (consistent errors)
  // ============================================================
  async function api(path, { method = "GET", body = null } = {}) {
    const opts = { method, headers: {} };
    if (body !== null) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); }
    catch { data = { ok: false, error: text || `HTTP ${res.status}` }; }

    if (!res.ok || !data || data.ok === false) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function withBusy(btn, fn, busyText = "Working…") {
    if (!btn) return fn();
    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyText;
    try { return await fn(); }
    finally {
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  // ============================================================
  // Local persistence
  // ============================================================
  const LS = {
    tab: "mlbts25.tab",
    meta: "mlbts25.meta",
    dev: "mlbts25.devForm",
    career: "mlbts25.careerForm",
    hof: "mlbts25.hofForm",
    search: "mlbts25.search",
    players: "mlbts25.playersTab",
    metrics: "mlbts25.metricsTab",
  };

  function lsGet(key, fallback = null) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch { return fallback; }
  }

  function lsSet(key, val) {
    try { localStorage.setItem(key, JSON.stringify(val)); } catch {}
  }

  // ============================================================
  // In-memory caches
  // ============================================================
  const MEM = {
    playersList: { ts: 0, data: null }, // /api/players
    playersByKey: new Map(),            // name|draft -> {ts,data}
  };

  function keyOf(name, draft) {
    return `${String(name || "").trim().toLowerCase()}|${Number(draft || 0)}`;
  }

  // ============================================================
  // Tab system: detect base tabs + inject new tabs
  // ============================================================
  const state = {
    activeTab: "dev",
    gameDate: null,
    charts: {
      war: null,
      roll: null,
      ballot: null,
      peer: null,
      metricsMain: null,
      metricsAux: null,
    },
    search: {
      modal: null,
      body: null,
      q: "",
      role: "",
      pos: "",
      ageMin: "",
      ageMax: "",
      limit: 80,
      sort: "updated", // updated | name | draft
    },
    playersTab: {
      q: "",
      role: "",
      pos: "",
      team: "",
      ageMin: "",
      ageMax: "",
      minPot: "",
      maxPot: "",
      sortKey: "updated_at",
      sortDir: "desc",
      limit: 200,
      show: ["name","draft_year","team","role","pos_code","age","curr_pot","updated_at"],
      computedCols: ["career_war","peak7_war","hof_now","hof_proj"],
      computed: {}, // key -> computed values
      pending: new Set(),
      lastRenderSig: "",
    },
    metricsTab: {
      selected: { name: "", draft_year: 0 },
      metric: "hof_now",        // hof_now | hof_proj | curr_pot | dev_delta | career_war | peak7_war
      stat: "hits",             // for optional stat time series if endpoints added later
      smoothing: 0,             // 0, 3, 5
      windowDays: 3650,         // 10y
    },
  };

  // Existing tabs in HTML
  const tabButtons = $$(".tab");
  const tabBar = tabButtons[0]?.parentElement || $(".tabs") || $(".tabbar") || document.body;

  // Existing tab -> panel mapping (from your current UI)
  const tabMap = {
    dev: $("#tab-dev"),
    career: $("#tab-career"),
    hof: $("#tab-hof"),
    inductees: $("#tab-inductees"),
    active: $("#tab-active"),
    // injected later:
    players: null,
    metrics: null,
  };

  function setTab(key) {
    state.activeTab = key;
    lsSet(LS.tab, key);

    // Toggle active classes for existing + injected tabs
    $$(".tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === key));

    Object.entries(tabMap).forEach(([k, el]) => {
      if (!el) return;
      el.style.display = (k === key) ? "" : "none";
    });

    // lightweight refresh
    if (key === "inductees") refreshInductees().catch(() => {});
    if (key === "active") refreshActive().catch(() => {});
    if (key === "players") refreshPlayersTab().catch(() => {});
    if (key === "metrics") refreshMetricsTab().catch(() => {});
  }

  function wireTabButtons() {
    $$(".tab").forEach((btn) => {
      btn.addEventListener("click", () => setTab(btn.dataset.tab));
    });
  }

  // Inject Players + Metrics tabs and panels without editing HTML/CSS.
  function injectNewTabsAndPanels() {
    // Find a panel container: existing panels are likely siblings
    const anyPanel = $("#tab-dev") || $("#tab-career") || $("#tab-hof");
    const panelsRoot = anyPanel?.parentElement || document.body;

    // Create tab buttons
    const mkTabBtn = (key, label) => {
      const b = document.createElement("button");
      b.className = "tab";
      b.type = "button";
      b.dataset.tab = key;
      b.textContent = label;
      return b;
    };

    // Insert buttons after existing ones
    // Try to locate a container that actually holds .tab buttons
    let tabsContainer = tabButtons[0]?.parentElement;
    if (!tabsContainer) {
      // fallback: create a container at top
      tabsContainer = document.createElement("div");
      tabsContainer.className = "tabs";
      document.body.insertBefore(tabsContainer, document.body.firstChild);
    }

    if (!$(`.tab[data-tab="players"]`, tabsContainer)) {
      tabsContainer.appendChild(mkTabBtn("players", "Players"));
    }
    if (!$(`.tab[data-tab="metrics"]`, tabsContainer)) {
      tabsContainer.appendChild(mkTabBtn("metrics", "Metrics"));
    }

    // Create panels
    const playersPanel = document.createElement("section");
    playersPanel.id = "tab-players";
    playersPanel.style.display = "none";
    playersPanel.innerHTML = `
      <div class="row" style="justify-content:space-between; align-items:flex-end;">
        <div>
          <h2 style="margin:0;">Players</h2>
          <p class="sub" style="margin:6px 0 0 0;">
            Latest saved state for every player. Filter, sort, rank, and load into other tabs.
          </p>
        </div>
        <div class="row" style="gap:10px; align-items:center;">
          <button class="btn secondary" id="btnPlayersRefresh">Refresh</button>
          <button class="btn secondary" id="btnPlayersCompute">Compute (WAR/HOF)</button>
        </div>
      </div>

      <div class="divider"></div>

      <div class="filterbar" style="align-items:flex-end; gap:10px; flex-wrap:wrap;">
        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Name</label>
          <input id="plQ" class="mini" placeholder="e.g., Ohtani" style="min-width:220px;">
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Team</label>
          <input id="plTeam" class="mini" placeholder="LAD" style="max-width:120px;">
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Role</label>
          <select id="plRole" class="mini">
            <option value="">All</option>
            <option value="H">H</option>
            <option value="SP">SP</option>
            <option value="RP">RP</option>
            <option value="CP">CP</option>
          </select>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Pos</label>
          <input id="plPos" class="mini" placeholder="SS" style="max-width:120px;">
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Age</label>
          <div class="row tight" style="gap:6px;">
            <input id="plAgeMin" class="mini" placeholder="min" style="max-width:90px;">
            <input id="plAgeMax" class="mini" placeholder="max" style="max-width:90px;">
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Potential</label>
          <div class="row tight" style="gap:6px;">
            <input id="plPotMin" class="mini" placeholder="min" style="max-width:90px;">
            <input id="plPotMax" class="mini" placeholder="max" style="max-width:90px;">
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Sort</label>
          <div class="row tight" style="gap:6px;">
            <select id="plSortKey" class="mini" style="min-width:170px;">
              <option value="updated_at">Most recent</option>
              <option value="name">Name</option>
              <option value="draft_year">Draft year</option>
              <option value="age">Age</option>
              <option value="curr_pot">Potential</option>
              <option value="career_war">Career WAR (computed)</option>
              <option value="peak7_war">Peak7 WAR (computed)</option>
              <option value="hof_now">HOF Now % (computed)</option>
              <option value="hof_proj">HOF Proj % (computed)</option>
            </select>
            <select id="plSortDir" class="mini" style="max-width:110px;">
              <option value="desc">Desc</option>
              <option value="asc">Asc</option>
            </select>
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Limit</label>
          <input id="plLimit" class="mini" placeholder="200" style="max-width:90px;">
        </div>
      </div>

      <div class="divider"></div>

      <div class="row" style="justify-content:space-between; align-items:center;">
        <p class="smallnote muted" id="plNote" style="margin:0;">
          Tip: Click headers to sort. Double-click row to load into current tab.
        </p>
        <p class="smallnote muted" id="plComputeNote" style="margin:0;"></p>
      </div>

      <div style="overflow:auto; max-height: 62vh; border:1px solid var(--line); border-radius: 14px;">
        <table class="table" id="playersTable">
          <thead>
            <tr id="playersHead"></tr>
          </thead>
          <tbody id="playersBody"></tbody>
        </table>
      </div>
    `;

    const metricsPanel = document.createElement("section");
    metricsPanel.id = "tab-metrics";
    metricsPanel.style.display = "none";
    metricsPanel.innerHTML = `
      <div class="row" style="justify-content:space-between; align-items:flex-end;">
        <div>
          <h2 style="margin:0;">Metrics</h2>
          <p class="sub" style="margin:6px 0 0 0;">
            Track player value and HOF odds over time (best-effort with current backend).
          </p>
        </div>
        <div class="row" style="gap:10px; align-items:center;">
          <button class="btn secondary" id="btnMetricsPick">Pick Player</button>
          <button class="btn secondary" id="btnMetricsRefresh">Refresh</button>
        </div>
      </div>

      <div class="divider"></div>

      <div class="filterbar" style="align-items:flex-end; gap:10px; flex-wrap:wrap;">
        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Player</label>
          <div class="pill" style="min-width: 320px;">
            <div class="row tight" style="justify-content:space-between;">
              <span id="mxPlayerLabel" class="muted">None selected</span>
              <span id="mxPlayerKey" class="smallnote muted"></span>
            </div>
          </div>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Metric</label>
          <select id="mxMetric" class="mini" style="min-width:220px;">
            <option value="hof_now">HOF Odds (Now)</option>
            <option value="hof_proj">HOF Odds (Projected)</option>
            <option value="curr_pot">Potential</option>
            <option value="dev_delta">Development Delta</option>
            <option value="career_war">Career WAR</option>
            <option value="peak7_war">Peak7 WAR</option>
          </select>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Smoothing</label>
          <select id="mxSmooth" class="mini" style="max-width:140px;">
            <option value="0">None</option>
            <option value="3">3-pt MA</option>
            <option value="5">5-pt MA</option>
          </select>
        </div>

        <div style="display:flex; flex-direction:column; gap:6px;">
          <label class="smallnote muted">Window</label>
          <select id="mxWindow" class="mini" style="min-width:160px;">
            <option value="365">1y</option>
            <option value="730">2y</option>
            <option value="1825">5y</option>
            <option value="3650" selected>10y</option>
            <option value="99999">All</option>
          </select>
        </div>
      </div>

      <div class="divider"></div>

      <div class="row" style="gap:12px; flex-wrap:wrap;">
        <div class="pill" style="flex:1; min-width: 320px;">
          <label class="muted">Main</label>
          <div style="height:320px; max-height:320px; position:relative; overflow:hidden;" data-chartwrap="1">
            <canvas id="mxChartMain"></canvas>
          </div>
        </div>

        <div class="pill" style="flex:1; min-width: 320px;">
          <label class="muted">Aux</label>
          <div style="height:220px; max-height:220px; position:relative; overflow:hidden;" data-chartwrap="1">
            <canvas id="mxChartAux"></canvas>
          </div>
        </div>
      </div>

      <p class="smallnote muted" id="mxNote" style="margin-top:10px;">
        With your current backend, time series uses: dev_history (potential+delta) and hof_results (odds).
        If those tables exist (they do), you’ll get real timelines.
      </p>
    `;

    // Append panels after existing ones
    panelsRoot.appendChild(playersPanel);
    panelsRoot.appendChild(metricsPanel);

    tabMap.players = playersPanel;
    tabMap.metrics = metricsPanel;

    // Wire new panel controls
    $("#btnPlayersRefresh", playersPanel)?.addEventListener("click", () =>
      withBusy($("#btnPlayersRefresh", playersPanel), refreshPlayersTab, "Refreshing…").catch((e) => toast(e.message, "error"))
    );
    $("#btnPlayersCompute", playersPanel)?.addEventListener("click", () =>
      withBusy($("#btnPlayersCompute", playersPanel), computePlayersEnrichment, "Computing…").catch((e) => toast(e.message, "error"))
    );

    $("#btnMetricsPick", metricsPanel)?.addEventListener("click", () => openPlayerSearch("metrics"));
    $("#btnMetricsRefresh", metricsPanel)?.addEventListener("click", () =>
      withBusy($("#btnMetricsRefresh", metricsPanel), refreshMetricsTab, "Refreshing…").catch((e) => toast(e.message, "error"))
    );

    // Wire inputs for Players tab
    const wirePlayersInput = (id, fn) => {
      const el = $("#" + id, playersPanel);
      if (!el) return;
      el.addEventListener("input", fn);
      el.addEventListener("change", fn);
    };
    const playersSync = debounce(() => {
      state.playersTab.q = ($("#plQ", playersPanel).value || "").trim();
      state.playersTab.team = ($("#plTeam", playersPanel).value || "").trim().toUpperCase();
      state.playersTab.role = ($("#plRole", playersPanel).value || "").trim().toUpperCase();
      state.playersTab.pos = ($("#plPos", playersPanel).value || "").trim().toUpperCase();
      state.playersTab.ageMin = ($("#plAgeMin", playersPanel).value || "").trim();
      state.playersTab.ageMax = ($("#plAgeMax", playersPanel).value || "").trim();
      state.playersTab.minPot = ($("#plPotMin", playersPanel).value || "").trim();
      state.playersTab.maxPot = ($("#plPotMax", playersPanel).value || "").trim();
      state.playersTab.sortKey = ($("#plSortKey", playersPanel).value || "updated_at").trim();
      state.playersTab.sortDir = ($("#plSortDir", playersPanel).value || "desc").trim();
      state.playersTab.limit = Number(($("#plLimit", playersPanel).value || "200").trim()) || 200;
      lsSet(LS.players, { ...state.playersTab, computed: {} });
      renderPlayersTable().catch(() => {});
    }, 120);

    ["plQ","plTeam","plRole","plPos","plAgeMin","plAgeMax","plPotMin","plPotMax","plSortKey","plSortDir","plLimit"]
      .forEach((id) => wirePlayersInput(id, playersSync));

    // Wire inputs for Metrics tab
    const mxSync = debounce(() => {
      state.metricsTab.metric = ($("#mxMetric", metricsPanel).value || "hof_now").trim();
      state.metricsTab.smoothing = Number(($("#mxSmooth", metricsPanel).value || "0").trim()) || 0;
      state.metricsTab.windowDays = Number(($("#mxWindow", metricsPanel).value || "3650").trim()) || 3650;
      lsSet(LS.metrics, { ...state.metricsTab });
      refreshMetricsTab().catch(() => {});
    }, 120);

    $("#mxMetric", metricsPanel)?.addEventListener("change", mxSync);
    $("#mxSmooth", metricsPanel)?.addEventListener("change", mxSync);
    $("#mxWindow", metricsPanel)?.addEventListener("change", mxSync);
  }

  // ============================================================
  // Meta: game date
  // ============================================================
  const gameDateInput = $("#gameDate");
  const btnSetDate = $("#btnSetDate");

  async function loadMeta() {
    const m = await api("/api/meta");
    state.gameDate = m.game_date;
    if (gameDateInput) gameDateInput.value = m.game_date;
    lsSet(LS.meta, { game_date: m.game_date });
  }

  btnSetDate?.addEventListener("click", () =>
    withBusy(btnSetDate, async () => {
      const gd = (gameDateInput?.value || "").trim();
      if (!gd) return toast("Pick a date first.", "warn");
      await api("/api/meta", { method: "POST", body: { game_date: gd } });
      state.gameDate = gd;
      lsSet(LS.meta, { game_date: gd });
      toast("Game date set.");
      if (state.activeTab === "active") refreshActive();
      if (state.activeTab === "players") refreshPlayersTab();
      if (state.activeTab === "metrics") refreshMetricsTab();
    }, "Saving…").catch((e) => toast(e.message, "error"))
  );

  // ============================================================
  // Role-based visibility (existing tabs)
  // ============================================================
  function applyRoleVisibility(role, tabKey) {
    role = String(role || "H").toUpperCase();

    if (tabKey === "dev") {
      const attrsH = $("#attrsH");
      const attrsP = $("#attrsP");
      const hitIn = $("#hitterInputs");
      const pitIn = $("#pitcherInputs");
      if (attrsH) attrsH.style.display = (role === "H") ? "" : "none";
      if (attrsP) attrsP.style.display = (role === "H") ? "none" : "";
      if (hitIn) hitIn.style.display = (role === "H") ? "" : "none";
      if (pitIn) pitIn.style.display = (role === "H") ? "none" : "";
    }

    if (tabKey === "career") {
      const totalsH = $("#totalsH");
      const totalsP = $("#totalsP");
      if (totalsH) totalsH.style.display = (role === "H") ? "" : "none";
      if (totalsP) totalsP.style.display = (role === "H") ? "none" : "";
    }
  }

  $("#pRole")?.addEventListener("change", (e) => applyRoleVisibility(e.target.value, "dev"));
  $("#cRole")?.addEventListener("change", (e) => applyRoleVisibility(e.target.value, "career"));

  // ============================================================
  // Smart input UX: parsing/normalization + validation
  // ============================================================
  function setInvalid(el, msg) {
    if (!el) return;
    el.dataset.invalid = "1";
    el.title = msg || "Invalid";
    el.style.outline = "2px solid rgba(220,53,69,.55)";
  }
  function clearInvalid(el) {
    if (!el) return;
    delete el.dataset.invalid;
    el.title = "";
    el.style.outline = "";
  }

  // Hitting rates: accept ".278", "0.278", "278"
  function normalizeRate3(raw, { max = 1.5 } = {}) {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (/^\d{3}$/.test(s)) s = "." + s;
    if (/^0\.\d+$/.test(s)) s = s.replace(/^0/, "");
    const v = Number(s);
    if (!Number.isFinite(v)) return String(raw).trim();
    const vv = clamp(v, 0, max);
    let out = vv.toFixed(3);
    if (vv < 1) out = out.replace(/^0/, "");
    return out;
  }

  function normalize2(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const v = Number(s);
    if (!Number.isFinite(v)) return s;
    return v.toFixed(2);
  }

  function normalizeInt(raw) {
    const s = String(raw || "").trim();
    if (!s) return "";
    const v = Number(s);
    if (!Number.isFinite(v)) return s;
    return String(Math.max(0, Math.round(v)));
  }

  // Convert MLBTS innings notation: 12.1 -> 12.33, 12.2 -> 12.67
  function normalizeIP(raw) {
    let s = String(raw || "").trim();
    if (!s) return "";
    const m = s.match(/^(\d+)(?:\.(\d))?$/);
    if (!m) return s;

    const whole = parseInt(m[1], 10);
    const frac = m[2] ? parseInt(m[2], 10) : 0;

    if (!m[2]) return String(whole);
    if (frac === 0) return String(whole);

    if (frac === 1 || frac === 2) {
      const val = whole + (frac === 1 ? (1 / 3) : (2 / 3));
      return val.toFixed(2);
    }

    // If they typed 12.5 etc, just keep 2dp
    return normalize2(s);
  }

  function maybeAutofillOPS() {
    const obpEl = $("#s_obp");
    const slgEl = $("#s_slg");
    const opsEl = $("#s_ops");
    if (!obpEl || !slgEl || !opsEl) return;

    const obp = Number(obpEl.value || "");
    const slg = Number(slgEl.value || "");
    const ops = String(opsEl.value || "").trim();

    if (Number.isFinite(obp) && Number.isFinite(slg) && !ops) {
      const v = obp + slg;
      opsEl.value = normalizeRate3(v, { max: 2.5 });
      toast("Autofilled OPS from OBP + SLG.");
    }
  }

  function validateHittingRates() {
    const baEl = $("#s_ba"), obpEl = $("#s_obp"), slgEl = $("#s_slg"), opsEl = $("#s_ops");
    if (!baEl || !obpEl || !slgEl || !opsEl) return;

    [baEl, obpEl, slgEl, opsEl].forEach(clearInvalid);

    const ba = Number(baEl.value || "");
    const obp = Number(obpEl.value || "");
    const slg = Number(slgEl.value || "");
    const ops = Number(opsEl.value || "");

    if (Number.isFinite(ba) && Number.isFinite(obp) && obp + 1e-9 < ba) {
      setInvalid(obpEl, "OBP should not be lower than BA.");
      setInvalid(baEl, "BA should not exceed OBP.");
      toast("Check BA/OBP (OBP < BA).", "warn");
    }

    if (Number.isFinite(obp) && Number.isFinite(slg) && Number.isFinite(ops)) {
      const expected = obp + slg;
      if (Math.abs(expected - ops) > 0.03) {
        setInvalid(opsEl, "OPS seems inconsistent with OBP + SLG.");
      }
    }
  }

  function wireSmartInputs() {
    ["s_ba", "s_obp", "s_slg", "s_ops"].forEach((id) => {
      const el = $("#" + id);
      if (!el) return;
      el.addEventListener("input", () => clearInvalid(el));
      el.addEventListener("blur", () => {
        clearInvalid(el);
        const max = (id === "s_ops") ? 2.5 : 1.5;
        el.value = normalizeRate3(el.value, { max });
        if (id === "s_obp" || id === "s_slg") maybeAutofillOPS();
        validateHittingRates();
      });
    });

    ["p_era", "p_whip", "p_kbb", "p_hr9", "p_bb9", "p_h9"].forEach((id) => {
      const el = $("#" + id);
      if (!el) return;
      el.addEventListener("input", () => clearInvalid(el));
      el.addEventListener("blur", () => {
        clearInvalid(el);
        el.value = normalize2(el.value);
      });
    });

    [
      "s_hr", "s_bb", "s_so", "s_sb", "s_hits",
      "p_sv", "p_bs", "p_hld",
      "pPA", "t_hits", "t_hr", "t_rbi", "t_bb", "t_sb", "t_games",
      "t_so", "t_wins", "t_saves", "t_games_p",
    ].forEach((id) => {
      const el = $("#" + id);
      if (!el) return;
      el.addEventListener("input", () => clearInvalid(el));
      el.addEventListener("blur", () => {
        clearInvalid(el);
        el.value = normalizeInt(el.value);
      });
    });

    ["pIP", "t_ip"].forEach((id) => {
      const el = $("#" + id);
      if (!el) return;
      el.addEventListener("input", () => clearInvalid(el));
      el.addEventListener("blur", () => {
        clearInvalid(el);
        const before = (el.value || "").trim();
        el.value = normalizeIP(el.value);
        const after = (el.value || "").trim();
        if (before && after && before !== after) toast(`IP converted: ${before} → ${after}`);
      });
    });

    ["pPot", "cPot"].forEach((id) => {
      const el = $("#" + id);
      if (!el) return;
      el.addEventListener("blur", () => {
        const v = Number(el.value || "");
        if (!String(el.value || "").trim()) return;
        if (!Number.isFinite(v) || v < 0 || v > 99) setInvalid(el, "Potential must be 0–99.");
      });
    });
  }

  // ============================================================
  // Chart.js: safe wrappers + safe destroy
  // ============================================================
  function ensureChartWrap(canvas, heightPx = 180) {
    if (!canvas) return;
    const parent = canvas.parentElement;
    if (!parent) return;

    // already a wrapper with fixed height?
    if (parent?.dataset?.chartWrap === "1") return;

    const wrap = document.createElement("div");
    wrap.dataset.chartWrap = "1";
    wrap.style.position = "relative";
    wrap.style.height = `${heightPx}px`;
    wrap.style.maxHeight = `${heightPx}px`;
    wrap.style.overflow = "hidden";

    parent.insertBefore(wrap, canvas);
    wrap.appendChild(canvas);

    canvas.style.display = "block";
    canvas.style.width = "100%";
    canvas.style.height = "100%";
  }

  function safeDestroyChart(key) {
    const c = state.charts[key];
    if (c && typeof c.destroy === "function") {
      try { c.destroy(); } catch {}
    }
    state.charts[key] = null;
  }

  // ============================================================
  // Awards & milestones UI (Career tab)
  // ============================================================
  const AWARD_KEYS = [
    ["all_star", "All-Star"],
    ["mvp", "MVP"],
    ["cy_young", "Cy Young"],
    ["roty", "ROTY"],
    ["reliever_oty", "Reliever OTY"],
    ["hank_aaron", "Hank Aaron"],
    ["gold_glove", "Gold Glove"],
    ["silver_slugger", "Silver Slugger"],
    ["batting_title", "Batting Title"],
    ["ws_mvp", "WS MVP"],
    ["playoff_mvp", "Playoff MVP"],
    ["world_series", "WS Rings"],
  ];

  const MILESTONE_KEYS = [
    ["hits_2000", "2000 Hits"],
    ["hits_2500", "2500 Hits"],
    ["hits_3000", "3000 Hits"],
    ["hr_300", "300 HR"],
    ["hr_400", "400 HR"],
    ["hr_500", "500 HR"],
    ["sb_300", "300 SB"],
    ["bb_1000", "1000 BB"],
    ["k_3000", "3000 K"],
    ["sv_300", "300 SV"],
    ["sv_400", "400 SV"],
    ["sv_500", "500 SV"],
  ];

  function renderAwardsUI() {
    const ag = $("#awardsGrid");
    const mg = $("#milestonesGrid");
    if (!ag || !mg) return;

    ag.innerHTML = "";
    for (const [k, label] of AWARD_KEYS) {
      const wrap = document.createElement("div");
      wrap.innerHTML = `
        <div class="pill" style="display:flex; gap:10px; align-items:center; justify-content:space-between;">
          <span>${esc(label)}</span>
          <input data-aw="${esc(k)}" inputmode="numeric" placeholder="0" style="max-width:74px; text-align:right;"/>
        </div>
      `;
      const inp = $("input", wrap);
      inp.addEventListener("blur", () => inp.value = normalizeInt(inp.value));
      ag.appendChild(wrap);
    }

    mg.innerHTML = "";
    for (const [k, label] of MILESTONE_KEYS) {
      const wrap = document.createElement("div");
      wrap.innerHTML = `
        <label class="pill" style="display:flex; gap:10px; align-items:center; justify-content:flex-start; cursor:pointer;">
          <input type="checkbox" data-ms="${esc(k)}" />
          <span>${esc(label)}</span>
        </label>
      `;
      mg.appendChild(wrap);
    }
  }

  function readAwardsFromUI() {
    const out = {};
    $$("input[data-aw]").forEach((inp) => {
      const k = inp.getAttribute("data-aw");
      const v = (inp.value || "").trim();
      if (!v) return;
      out[k] = Number(v) || 0;
    });
    return out;
  }

  function readMilestonesFromUI() {
    const out = {};
    $$("input[data-ms]").forEach((chk) => {
      const k = chk.getAttribute("data-ms");
      out[k] = !!chk.checked;
    });
    return out;
  }

  function setAwardsUI(obj = {}) {
    $$("input[data-aw]").forEach((inp) => {
      const k = inp.getAttribute("data-aw");
      inp.value = (obj && obj[k] != null) ? String(obj[k]) : "";
    });
  }

  function setMilestonesUI(obj = {}) {
    $$("input[data-ms]").forEach((chk) => {
      const k = chk.getAttribute("data-ms");
      chk.checked = !!(obj && obj[k]);
    });
  }

  // ============================================================
  // Career WAR table (year-by-year)
  // ============================================================
  const warTableBody = $("#warTable tbody");
  const btnAddYear = $("#btnAddYear");
  const btnClearYears = $("#btnClearYears");

  function addSeasonRow(row = {}) {
    if (!warTableBody) return;
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><input class="mini" data-s="season_year" inputmode="numeric" placeholder="2031" value="${esc(row.season_year ?? "")}"></td>
      <td><input class="mini" data-s="war" placeholder="2.80" value="${esc(row.war ?? "")}"></td>
      <td><input class="mini" data-s="games" inputmode="numeric" placeholder="0" value="${esc(row.games ?? "")}"></td>
      <td><input class="mini" data-s="pa" inputmode="numeric" placeholder="0" value="${esc(row.pa ?? "")}"></td>
      <td><input class="mini" data-s="ip" placeholder="0" value="${esc(row.ip ?? "")}"></td>
    `;
    const yr = $('input[data-s="season_year"]', tr);
    const war = $('input[data-s="war"]', tr);
    const ip = $('input[data-s="ip"]', tr);
    const games = $('input[data-s="games"]', tr);
    const pa = $('input[data-s="pa"]', tr);

    yr.addEventListener("blur", () => yr.value = normalizeInt(yr.value));
    games.addEventListener("blur", () => games.value = normalizeInt(games.value));
    pa.addEventListener("blur", () => pa.value = normalizeInt(pa.value));
    war.addEventListener("blur", () => {
      const v = Number(war.value || "");
      if (!String(war.value || "").trim()) return;
      if (!Number.isFinite(v)) return;
      war.value = v.toFixed(2);
    });
    ip.addEventListener("blur", () => ip.value = normalizeIP(ip.value));

    warTableBody.appendChild(tr);
  }

  btnAddYear?.addEventListener("click", () => addSeasonRow({}));

  btnClearYears?.addEventListener("click", () => {
    if (warTableBody) warTableBody.innerHTML = "";
    drawWarCharts([]);
  });

  function readSeasonsFromTable() {
    const out = [];
    if (!warTableBody) return out;

    for (const tr of Array.from(warTableBody.children)) {
      const get = (k) => $('input[data-s="' + k + '"]', tr)?.value?.trim() || "";
      const season_year = get("season_year") ? parseInt(get("season_year"), 10) : null;
      if (!season_year) continue;

      out.push({
        season_year,
        war: get("war") ? Number(get("war")) : null,
        games: get("games") ? parseInt(get("games"), 10) : null,
        pa: get("pa") ? parseInt(get("pa"), 10) : null,
        ip: get("ip") ? Number(get("ip")) : null,
        stats: {},
        awards: {},
        milestones: {},
      });
    }

    out.sort((a, b) => a.season_year - b.season_year);
    return out;
  }

  // ============================================================
  // Charts (existing WAR charts)
  // ============================================================
  const drawWarCharts = (() => {
    let lastSig = "";
    const run = (seasons) => {
      const warCanvas = $("#warChart");
      const rollCanvas = $("#rollChart");
      if (!warCanvas || !rollCanvas || !window.Chart) return;

      ensureChartWrap(warCanvas, 170);
      ensureChartWrap(rollCanvas, 170);

      const sig = JSON.stringify(seasons.map((s) => [s.season_year, s.war ?? null]));
      if (sig === lastSig) return;
      lastSig = sig;

      const labels = seasons.map((s) => String(s.season_year));
      const wars = seasons.map((s) => (s.war == null ? 0 : Number(s.war)));

      const roll3 = wars.map((_, i) => {
        const a = Math.max(0, i - 2);
        const slice = wars.slice(a, i + 1);
        return slice.reduce((x, y) => x + y, 0);
      });

      safeDestroyChart("war");
      safeDestroyChart("roll");

      state.charts.war = new Chart(warCanvas.getContext("2d"), {
        type: "line",
        data: { labels, datasets: [{ label: "WAR", data: wars, tension: 0.2 }] },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          scales: { y: { suggestedMin: 0 } },
          plugins: { legend: { display: true } }
        }
      });

      state.charts.roll = new Chart(rollCanvas.getContext("2d"), {
        type: "line",
        data: { labels, datasets: [{ label: "Rolling 3-Year WAR", data: roll3, tension: 0.2 }] },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          scales: { y: { suggestedMin: 0 } },
          plugins: { legend: { display: true } }
        }
      });
    };
    return debounce(run, 180);
  })();

  function drawBallotChart(path) {
    const c = $("#ballotChart");
    if (!c || !window.Chart) return;

    ensureChartWrap(c, 240);

    const labels = (path || []).map((_, i) => "Y" + (i + 1));
    const pct = (path || []).map((x) => Math.round(1000 * x) / 10);

    safeDestroyChart("ballot");

    const line75 = pct.map(() => 75);

    state.charts.ballot = new Chart(c.getContext("2d"), {
      type: "line",
      data: {
        labels,
        datasets: [
          { label: "Vote %", data: pct, tension: 0.2 },
          { label: "75% (Induction)", data: line75, tension: 0, borderDash: [6, 6], pointRadius: 0 }
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        scales: { y: { min: 0, max: 100 } },
        plugins: {
          tooltip: {
            callbacks: { label: (ctx) => `${ctx.dataset.label}: ${Number(ctx.parsed.y).toFixed(1)}%` }
          }
        }
      }
    });
  }

  function drawPeerChart(peers, target) {
    const c = $("#peerChart");
    if (!c || !window.Chart) return;

    ensureChartWrap(c, 260);

    const pts = (peers || []).map((p) => ({
      x: Number(p.career_war || 0),
      y: Number(p.peak7_war || 0),
      name: p.name,
      draft_year: p.draft_year,
      role: p.role,
      pos: p.pos_code || "",
      age: p.age ?? "",
    }));

    const t = target ? {
      x: Number(target.career_war || 0),
      y: Number(target.peak7_war || 0),
      name: target.name,
      draft_year: target.draft_year
    } : null;

    safeDestroyChart("peer");

    state.charts.peer = new Chart(c.getContext("2d"), {
      type: "scatter",
      data: {
        datasets: [
          { label: "Peers", data: pts },
          ...(t ? [{ label: "Selected", data: [t], pointRadius: 6 }] : []),
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        parsing: false,
        plugins: {
          tooltip: {
            callbacks: {
              label: (ctx) => {
                const r = ctx.raw || {};
                if (r.name) return `${r.name} (${r.draft_year}) — Career ${r.x.toFixed(1)}, Peak7 ${r.y.toFixed(1)}`;
                return `Career ${ctx.raw.x}, Peak7 ${ctx.raw.y}`;
              },
            },
          },
        },
        scales: {
          x: { title: { display: true, text: "Career WAR" } },
          y: { title: { display: true, text: "Peak7 WAR" } },
        },
        onClick: async (_evt, elements) => {
          if (!elements || !elements.length) return;
          const el = elements[0];
          const ds = state.charts.peer.data.datasets[el.datasetIndex];
          const point = ds.data[el.index];
          if (point?.name && point?.draft_year) {
            await loadPlayerIntoActiveTab(point.name, point.draft_year);
            toast("Loaded player from chart.");
          }
        }
      },
    });
  }

  // ============================================================
  // Player Search Modal (Injected) + ability to route selection
  // ============================================================
  function ensureSearchModal() {
    if (state.search.modal) return;

    const saved = lsGet(LS.search, null);
    if (saved) Object.assign(state.search, saved);

    const modal = document.createElement("div");
    modal.id = "playerSearchModal";
    modal.style.display = "none";
    modal.style.position = "fixed";
    modal.style.inset = "0";
    modal.style.background = "rgba(0,0,0,.25)";
    modal.style.zIndex = "90";

    modal.innerHTML = `
      <div style="max-width:1040px; margin: 64px auto; background:#fff; border:1px solid var(--line); border-radius: 18px; box-shadow: var(--shadow); padding: 14px;">
        <div class="row" style="justify-content:space-between; align-items:center;">
          <div>
            <h2 style="margin:0;">Player Search</h2>
            <p class="sub" style="margin:6px 0 0 0;">Search saved players and load into Dev/Career/HOF/Metrics.</p>
          </div>
          <div class="row" style="gap:10px;">
            <button class="btn secondary" id="psClose">Close</button>
          </div>
        </div>

        <div class="divider"></div>

        <div class="filterbar" style="margin-bottom:10px; align-items:flex-end;">
          <div style="display:flex; flex-direction:column; gap:6px;">
            <label class="smallnote muted">Name contains</label>
            <input id="psQ" class="mini" placeholder="e.g., Trout" style="min-width:240px;"/>
          </div>

          <div style="display:flex; flex-direction:column; gap:6px;">
            <label class="smallnote muted">Role</label>
            <select id="psRole" class="mini">
              <option value="">All</option>
              <option value="H">H</option>
              <option value="SP">SP</option>
              <option value="RP">RP</option>
              <option value="CP">CP</option>
            </select>
          </div>

          <div style="display:flex; flex-direction:column; gap:6px;">
            <label class="smallnote muted">Pos</label>
            <input id="psPos" class="mini" placeholder="SS" style="max-width:120px;"/>
          </div>

          <div style="display:flex; flex-direction:column; gap:6px;">
            <label class="smallnote muted">Age min</label>
            <input id="psAgeMin" class="mini" placeholder="18" style="max-width:110px;"/>
          </div>

          <div style="display:flex; flex-direction:column; gap:6px;">
            <label class="smallnote muted">Age max</label>
            <input id="psAgeMax" class="mini" placeholder="40" style="max-width:110px;"/>
          </div>

          <div style="display:flex; flex-direction:column; gap:6px;">
            <label class="smallnote muted">Sort</label>
            <select id="psSort" class="mini">
              <option value="updated">Most recent</option>
              <option value="name">Name</option>
              <option value="draft">Draft year</option>
            </select>
          </div>

          <div class="row" style="gap:10px;">
            <button class="btn secondary" id="psSearch">Search</button>
          </div>
        </div>

        <table class="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Draft</th>
              <th>Team</th>
              <th>Role</th>
              <th>Pos</th>
              <th>Age</th>
              <th>Pot</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="psBody"></tbody>
        </table>

        <p class="smallnote muted" style="margin-top:10px;">
          Keyboard: <b>Enter</b> to search, <b>Esc</b> to close, <b>Ctrl+K</b> opens search anywhere.
        </p>
      </div>
    `;

    document.body.appendChild(modal);

    state.search.modal = modal;
    state.search.body = $("#psBody", modal);

    const close = () => {
      modal.style.display = "none";
      lsSet(LS.search, {
        q: state.search.q, role: state.search.role, pos: state.search.pos,
        ageMin: state.search.ageMin, ageMax: state.search.ageMax,
        limit: state.search.limit, sort: state.search.sort
      });
      delete modal.dataset.route;
    };

    $("#psClose", modal).addEventListener("click", close);
    modal.addEventListener("click", (e) => { if (e.target === modal) close(); });

    modal.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
    });

    const run = () => runPlayerSearch();
    $("#psSearch", modal).addEventListener("click", run);
    $("#psQ", modal).addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });

    const sync = () => {
      state.search.q = ($("#psQ", modal).value || "").trim();
      state.search.role = ($("#psRole", modal).value || "").trim().toUpperCase();
      state.search.pos = ($("#psPos", modal).value || "").trim().toUpperCase();
      state.search.ageMin = ($("#psAgeMin", modal).value || "").trim();
      state.search.ageMax = ($("#psAgeMax", modal).value || "").trim();
      state.search.sort = ($("#psSort", modal).value || "updated").trim();
    };

    ["psQ", "psRole", "psPos", "psAgeMin", "psAgeMax", "psSort"].forEach((id) => {
      $("#" + id, modal).addEventListener("input", sync);
      $("#" + id, modal).addEventListener("change", sync);
    });

    $("#psQ", modal).value = state.search.q || "";
    $("#psRole", modal).value = state.search.role || "";
    $("#psPos", modal).value = state.search.pos || "";
    $("#psAgeMin", modal).value = state.search.ageMin || "";
    $("#psAgeMax", modal).value = state.search.ageMax || "";
    $("#psSort", modal).value = state.search.sort || "updated";
  }

  function openPlayerSearch(route = "") {
    ensureSearchModal();
    const modal = state.search.modal;

    if (route) modal.dataset.route = route;

    $("#psQ", modal).value = state.search.q || "";
    $("#psRole", modal).value = state.search.role || "";
    $("#psPos", modal).value = state.search.pos || "";
    $("#psAgeMin", modal).value = state.search.ageMin || "";
    $("#psAgeMax", modal).value = state.search.ageMax || "";
    $("#psSort", modal).value = state.search.sort || "updated";

    modal.style.display = "";
    $("#psQ", modal).focus();

    runPlayerSearch();
  }

  async function runPlayerSearch() {
    const modal = state.search.modal;
    const q = ($("#psQ", modal).value || "").trim();
    const role = ($("#psRole", modal).value || "").trim().toUpperCase();
    const pos = ($("#psPos", modal).value || "").trim().toUpperCase();
    const ageMinRaw = ($("#psAgeMin", modal).value || "").trim();
    const ageMaxRaw = ($("#psAgeMax", modal).value || "").trim();
    const sort = ($("#psSort", modal).value || "updated").trim();

    Object.assign(state.search, { q, role, pos, ageMin: ageMinRaw, ageMax: ageMaxRaw, sort });
    lsSet(LS.search, { ...state.search });

    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (role) params.set("role", role);
    if (pos) params.set("pos", pos);
    if (ageMinRaw) params.set("age_min", String(parseInt(ageMinRaw, 10)));
    if (ageMaxRaw) params.set("age_max", String(parseInt(ageMaxRaw, 10)));
    params.set("limit", String(state.search.limit || 80));
    params.set("sort", sort);

    try {
      let data;
      try {
        data = await api("/api/players/search?" + params.toString());
      } catch {
        const all = await api("/api/players");
        let list = all.players || [];

        const ageMin = ageMinRaw ? parseInt(ageMinRaw, 10) : null;
        const ageMax = ageMaxRaw ? parseInt(ageMaxRaw, 10) : null;

        list = list.filter((p) => {
          if (q && !String(p.name || "").toLowerCase().includes(q.toLowerCase())) return false;
          if (role && String(p.role || "").toUpperCase() !== role) return false;
          if (pos && String(p.pos_code || "").toUpperCase() !== pos) return false;
          if (ageMin !== null && (p.age == null || p.age === "" || Number(p.age) < ageMin)) return false;
          if (ageMax !== null && (p.age == null || p.age === "" || Number(p.age) > ageMax)) return false;
          return true;
        });

        if (sort === "name") list.sort((a, b) => String(a.name).localeCompare(String(b.name)));
        else if (sort === "draft") list.sort((a, b) => Number(b.draft_year || 0) - Number(a.draft_year || 0));
        else list.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));

        data = { ok: true, players: list.slice(0, state.search.limit || 80) };
      }

      renderPlayerSearchResults(data.players || []);
    } catch (e) {
      toast(e.message, "error");
    }
  }

  function renderPlayerSearchResults(players) {
    const body = state.search.body;
    if (!body) return;

    body.innerHTML = "";
    if (!players.length) {
      body.innerHTML = `<tr><td colspan="8" class="muted">No matches.</td></tr>`;
      return;
    }

    const modal = state.search.modal;

    const route = (modal?.dataset?.route || "").trim();

    for (const p of players) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${esc(p.name)}</td>
        <td>${esc(p.draft_year)}</td>
        <td>${esc(p.team || "")}</td>
        <td>${esc(p.role || "")}</td>
        <td>${esc(p.pos_code || "")}</td>
        <td>${esc(p.age ?? "")}</td>
        <td>${esc(p.curr_pot ?? "")}</td>
        <td>
          <button class="btn secondary" data-load="1">Load</button>
        </td>
      `;

      const doLoad = async () => {
        if (route === "metrics") {
          state.metricsTab.selected = { name: p.name, draft_year: Number(p.draft_year || 0) };
          lsSet(LS.metrics, { ...state.metricsTab });
          $("#mxPlayerLabel") && ($("#mxPlayerLabel").textContent = `${p.name} (${p.draft_year})`);
          $("#mxPlayerKey") && ($("#mxPlayerKey").textContent = "");
          state.search.modal.style.display = "none";
          delete state.search.modal.dataset.route;
          toast("Selected for Metrics.");
          await refreshMetricsTab();
          return;
        }
        await loadPlayerIntoActiveTab(p.name, p.draft_year);
        state.search.modal.style.display = "none";
        delete state.search.modal.dataset.route;
      };

      $("button[data-load]", tr).addEventListener("click", doLoad);
      tr.addEventListener("dblclick", doLoad);

      body.appendChild(tr);
    }
  }

  // Inject “Find Player” buttons + top utilities
  function injectFindButtons() {
    const mkBtn = (txt = "Find Player", route = "") => {
      const b = document.createElement("button");
      b.className = "btn secondary";
      b.type = "button";
      b.textContent = txt;
      b.addEventListener("click", () => openPlayerSearch(route));
      return b;
    };

    const devRow = closestRow($("#pName")) || closestRow($("#pDraft"));
    if (devRow && !devRow.dataset.findInjected) {
      devRow.appendChild(mkBtn("Find Player"));
      devRow.dataset.findInjected = "1";
    }

    const careerRow = closestRow($("#cName")) || closestRow($("#cDraft"));
    if (careerRow && !careerRow.dataset.findInjected) {
      careerRow.appendChild(mkBtn("Find Player"));
      careerRow.dataset.findInjected = "1";
    }

    const hofRow = closestRow($("#hName")) || closestRow($("#hDraft"));
    if (hofRow && !hofRow.dataset.findInjected) {
      hofRow.appendChild(mkBtn("Find Player"));
      hofRow.dataset.findInjected = "1";
    }

    const topControls = $(".top-controls");
    if (topControls && !topControls.dataset.extraInjected) {
      const pill = document.createElement("div");
      pill.className = "pill";
      pill.innerHTML = `
        <label>Utilities</label>
        <div class="row tight" style="gap:8px;">
          <button class="btn secondary" id="btnFindTop">Find Player</button>
          <button class="btn secondary" id="btnExportJson">Export JSON</button>
        </div>
      `;
      topControls.appendChild(pill);

      $("#btnFindTop")?.addEventListener("click", () => openPlayerSearch(""));
      $("#btnExportJson")?.addEventListener("click", () => window.open("/api/export/json", "_blank", "noopener"));

      topControls.dataset.extraInjected = "1";
    }
  }

  // Global shortcut Ctrl+K opens search
  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openPlayerSearch("");
    }
  });

  // ============================================================
  // Load player into current tab (existing tabs)
  // ============================================================
  async function loadPlayerIntoActiveTab(name, draftYear) {
    const res = await api("/api/player/get", { method: "POST", body: { name, draft_year: draftYear } });
    if (!res.found) return toast("Player not found.", "warn");

    const player = res.player || {};
    const role = (player.role || "H").toUpperCase();

    if (state.activeTab === "dev") {
      $("#pName").value = player.name || "";
      $("#pDraft").value = player.draft_year || "";
      $("#pRole").value = role;
      $("#pTeam").value = player.team || "";
      $("#pPos").value = player.pos_code || "";
      $("#pAge").value = player.age ?? "";
      $("#pPot").value = player.curr_pot ?? "";
      applyRoleVisibility(role, "dev");
      await refreshLastDevNote();
      persistFormsDebounced();
      toast("Loaded into Development.");
      return;
    }

    if (state.activeTab === "career") {
      $("#cName").value = player.name || "";
      $("#cDraft").value = player.draft_year || "";
      $("#cRole").value = role;
      $("#cTeam").value = player.team || "";
      $("#cPos").value = player.pos_code || "";
      $("#cAge").value = player.age ?? "";
      $("#cPot").value = player.curr_pot ?? "";
      applyRoleVisibility(role, "career");
      fillCareerFromGet(res);
      persistFormsDebounced();
      toast("Loaded into Career.");
      return;
    }

    $("#hName").value = player.name || "";
    $("#hDraft").value = player.draft_year || "";
    persistFormsDebounced();
    toast("Loaded identity (HOF).");
  }

  // ============================================================
  // Development tab
  // ============================================================
  const btnComputeDev = $("#btnComputeDev");
  const btnApplyDev = $("#btnApplyDev");
  const btnClearDev = $("#btnClearDev");

  function devPayload() {
    const role = ($("#pRole")?.value || "H").toUpperCase();
    const stats = {};

    if (role === "H") {
      stats.ba = $("#s_ba")?.value || "";
      stats.obp = $("#s_obp")?.value || "";
      stats.slg = $("#s_slg")?.value || "";
      stats.ops = $("#s_ops")?.value || "";
      stats.hr = $("#s_hr")?.value || "";
      stats.bb = $("#s_bb")?.value || "";
      stats.so = $("#s_so")?.value || "";
      stats.sb = $("#s_sb")?.value || "";
      stats.hits = $("#s_hits")?.value || "";
    } else {
      stats.era = $("#p_era")?.value || "";
      stats.kbb = $("#p_kbb")?.value || "";
      stats.whip = $("#p_whip")?.value || "";
      stats.hr9 = $("#p_hr9")?.value || "";
      stats.bb9 = $("#p_bb9")?.value || "";
      stats.h9 = $("#p_h9")?.value || "";
      stats.sv = $("#p_sv")?.value || "";
      stats.bs = $("#p_bs")?.value || "";
      stats.hld = $("#p_hld")?.value || "";
    }

    const attrs = {};
    if (role === "H") {
      attrs.con_l = $("#a_con_l")?.value || "";
      attrs.con_r = $("#a_con_r")?.value || "";
      attrs.pow_l = $("#a_pow_l")?.value || "";
      attrs.pow_r = $("#a_pow_r")?.value || "";
      attrs.vis = $("#a_vis")?.value || "";
    } else {
      attrs.vel = $("#a_vel")?.value || "";
      attrs.ctl = $("#a_ctl")?.value || "";
      attrs.brk = $("#a_brk")?.value || "";
    }

    return {
      game_date: state.gameDate || ($("#gameDate")?.value || ""),
      name: ($("#pName")?.value || "").trim(),
      draft_year: Number($("#pDraft")?.value || 0),
      team: ($("#pTeam")?.value || "").trim(),
      role,
      pos_code: ($("#pPos")?.value || "").trim().toUpperCase(),
      age: Number($("#pAge")?.value || 0),
      curr_pot: Number($("#pPot")?.value || 0),
      pa: ($("#pPA")?.value || "").trim(),
      ip: ($("#pIP")?.value || "").trim(),
      stats,
      attrs,
    };
  }

  function fillDevExplain(detail) {
    const el = $("#devExplain");
    if (!el) return;
    if (!detail) { el.textContent = "—"; return; }

    const parts = [];
    parts.push(`Age tilt: ${detail.age_tilt}`);
    parts.push(`Perf: ${detail.perf}`);
    parts.push(`Conf: ${detail.conf}`);
    parts.push(`Class Q: ${detail.class_q}`);
    parts.push(detail.regime === 1 ? "Regime: breakout" : detail.regime === -1 ? "Regime: bust" : "Regime: normal");
    el.textContent = parts.join(" • ");
  }

  function fillAttrExplain(attrRes) {
    const el = $("#attrExplain");
    const out = $("#attrOut");
    if (!el || !out) return;

    if (!attrRes || !attrRes.updated) {
      el.textContent = "Fill attributes to see updates.";
      out.textContent = "";
      return;
    }
    el.textContent = "Proposed attribute updates:";
    out.textContent = JSON.stringify(attrRes.attrs_new || {}, null, 2);
  }

  function devIdentityValid(payload) {
    if (!payload.name || !payload.draft_year) return "Enter Name + Draft Year.";
    if (!payload.age || payload.age < 10) return "Enter Age.";
    if (!Number.isFinite(payload.curr_pot)) return "Enter current potential.";
    if (payload.curr_pot < 0 || payload.curr_pot > 99) return "Potential must be 0–99.";
    return null;
  }

  btnComputeDev?.addEventListener("click", () =>
    withBusy(btnComputeDev, async () => {
      const payload = devPayload();
      const errMsg = devIdentityValid(payload);
      if (errMsg) return toast(errMsg, "warn");

      const res = await api("/api/dev/compute", { method: "POST", body: payload });
      const dev = res.dev;

      $("#kOld").textContent = String(dev.old_pot);
      $("#kNew").textContent = String(dev.new_pot);
      $("#kDelta").textContent = (dev.delta >= 0 ? "+" : "") + String(dev.delta);

      fillDevExplain(dev.detail);
      fillAttrExplain(res.attr);

      btnApplyDev.dataset.oldPot = String(dev.old_pot);
      btnApplyDev.dataset.newPot = String(dev.new_pot);
      btnApplyDev.dataset.detail = JSON.stringify(dev.detail || {});
      btnApplyDev.dataset.attrsNew = JSON.stringify((res.attr && res.attr.attrs_new) ? res.attr.attrs_new : {});
      persistFormsDebounced();
      toast("Development computed.");
    }, "Computing…").catch((e) => toast(e.message, "error"))
  );

  btnApplyDev?.addEventListener("click", () =>
    withBusy(btnApplyDev, async () => {
      const payload = devPayload();
      const errMsg = devIdentityValid(payload);
      if (errMsg) return toast(errMsg, "warn");

      const oldPot = Number(btnApplyDev.dataset.oldPot || "");
      const newPot = Number(btnApplyDev.dataset.newPot || "");
      if (!Number.isFinite(oldPot) || !Number.isFinite(newPot)) return toast("Run Compute Development first.", "warn");

      const detail = JSON.parse(btnApplyDev.dataset.detail || "{}");
      const attrsNew = JSON.parse(btnApplyDev.dataset.attrsNew || "{}");

      await api("/api/dev/apply", {
        method: "POST",
        body: {
          name: payload.name,
          draft_year: payload.draft_year,
          game_date: payload.game_date,
          old_pot: oldPot,
          new_pot: newPot,
          detail,
          attrs_new: attrsNew,
          pa_since: payload.pa || null,
          ip_since: payload.ip || null,
        }
      });

      toast("Applied to DB.");
      MEM.playersList.ts = 0; // invalidate
      await refreshLastDevNote();
      if (state.activeTab === "players") refreshPlayersTab();
      if (state.activeTab === "metrics") refreshMetricsTab();
    }, "Applying…").catch((e) => toast(e.message, "error"))
  );

  btnClearDev?.addEventListener("click", () => {
    [
      "pName", "pDraft", "pTeam", "pPos", "pAge", "pPot", "pPA", "pIP",
      "s_ba", "s_obp", "s_slg", "s_ops", "s_hr", "s_bb", "s_so", "s_sb", "s_hits",
      "p_era", "p_kbb", "p_whip", "p_hr9", "p_bb9", "p_h9", "p_sv", "p_bs", "p_hld",
      "a_con_l", "a_con_r", "a_pow_l", "a_pow_r", "a_vis", "a_vel", "a_ctl", "a_brk"
    ].forEach((id) => { const el = $("#" + id); if (el) el.value = ""; });

    $("#kOld").textContent = "—";
    $("#kNew").textContent = "—";
    $("#kDelta").textContent = "—";
    $("#devExplain").textContent = "Run Compute Development.";
    $("#attrExplain").textContent = "Fill attributes to see updates.";
    $("#attrOut").textContent = "";

    persistFormsDebounced();
    toast("Cleared Dev.");
  });

  async function refreshLastDevNote() {
    const name = ($("#pName")?.value || "").trim();
    const dy = Number($("#pDraft")?.value || 0);
    const note = $("#lastDevNote");
    if (!note || !name || !dy) return;

    try {
      const r = await api("/api/dev/last", { method: "POST", body: { name, draft_year: dy } });
      if (!r.found) return (note.textContent = "Last dev: —");
      if (!r.has_last) return (note.textContent = "Last dev: none");
      const last = r.last;
      note.textContent = `Last dev: ${last.run_game_date} (${(last.delta >= 0 ? "+" : "")}${Number(last.delta).toFixed(2)})`;
    } catch {
      note.textContent = "Last dev: —";
    }
  }

  // ============================================================
  // Career tab
  // ============================================================
  const btnPrefill = $("#btnPrefill");
  const btnSaveCareer = $("#btnSaveCareer");
  const btnClearCareer = $("#btnClearCareer");
  const btnDeletePlayer = $("#btnDeletePlayer");

  function fillCareerFromGet(res) {
    const seasons = res.seasons || [];
    const totals = res.career_totals || {};

    if (warTableBody) warTableBody.innerHTML = "";
    seasons
      .filter((s) => s.season_year && Number(s.season_year) > 0)
      .sort((a, b) => a.season_year - b.season_year)
      .forEach((s) =>
        addSeasonRow({
          season_year: s.season_year,
          war: s.war ?? "",
          games: s.games ?? "",
          pa: s.pa ?? "",
          ip: s.ip ?? "",
        })
      );

    drawWarCharts(readSeasonsFromTable());

    const role = ($("#cRole")?.value || "H").toUpperCase();
    if (role === "H") {
      $("#t_hits").value = totals.hits ?? "";
      $("#t_hr").value = totals.hr ?? "";
      $("#t_rbi").value = totals.rbi ?? "";
      $("#t_bb").value = totals.bb ?? "";
      $("#t_sb").value = totals.sb ?? "";
      $("#t_games").value = totals.games ?? "";
    } else {
      $("#t_so").value = totals.so ?? "";
      $("#t_wins").value = totals.wins ?? "";
      $("#t_saves").value = totals.saves ?? "";
      $("#t_ip").value = totals.ip ?? "";
      $("#t_era").value = totals.era ?? "";
      $("#t_games_p").value = totals.games ?? "";
    }

    $("#o_career_war").value = totals._override_career_war ?? "";
    $("#o_peak7_war").value = totals._override_peak7_war ?? "";

    const latest = seasons.slice().sort((a, b) => (b.season_year || 0) - (a.season_year || 0))[0];
    setAwardsUI(latest?.awards || {});
    setMilestonesUI(latest?.milestones || {});
  }

  btnPrefill?.addEventListener("click", () =>
    withBusy(btnPrefill, async () => {
      const name = ($("#cName")?.value || "").trim();
      const dy = Number($("#cDraft")?.value || 0);
      if (!name || !dy) return toast("Enter Name + Draft Year.", "warn");

      const res = await api("/api/player/get", { method: "POST", body: { name, draft_year: dy } });
      if (!res.found) return toast("No saved player found.", "warn");

      const p = res.player;
      $("#cRole").value = (p.role || "H").toUpperCase();
      $("#cTeam").value = p.team || "";
      $("#cPos").value = p.pos_code || "";
      $("#cAge").value = p.age ?? "";
      $("#cPot").value = p.curr_pot ?? "";
      applyRoleVisibility($("#cRole").value, "career");

      fillCareerFromGet(res);
      persistFormsDebounced();
      toast("Prefilled from DB.");
    }, "Loading…").catch((e) => toast(e.message, "error"))
  );

  btnSaveCareer?.addEventListener("click", () =>
    withBusy(btnSaveCareer, async () => {
      const name = ($("#cName")?.value || "").trim();
      const dy = Number($("#cDraft")?.value || 0);
      if (!name || !dy) return toast("Enter Name + Draft Year.", "warn");

      const role = ($("#cRole")?.value || "H").toUpperCase();

      let seasons = readSeasonsFromTable();
      const awards = readAwardsFromUI();
      const milestones = readMilestonesFromUI();

      const gameYear = Number(String(state.gameDate || "").slice(0, 4)) || 2030;
      if (!seasons.length) {
        seasons = [{
          season_year: gameYear,
          war: null, games: null, pa: null, ip: null,
          stats: {},
          awards,
          milestones,
        }];
      } else {
        const last = seasons[seasons.length - 1];
        last.awards = awards;
        last.milestones = milestones;
      }

      const career_totals = {};
      if (role === "H") {
        career_totals.hits = ($("#t_hits")?.value || "").trim();
        career_totals.hr = ($("#t_hr")?.value || "").trim();
        career_totals.rbi = ($("#t_rbi")?.value || "").trim();
        career_totals.bb = ($("#t_bb")?.value || "").trim();
        career_totals.sb = ($("#t_sb")?.value || "").trim();
        career_totals.games = ($("#t_games")?.value || "").trim();
      } else {
        career_totals.so = ($("#t_so")?.value || "").trim();
        career_totals.wins = ($("#t_wins")?.value || "").trim();
        career_totals.saves = ($("#t_saves")?.value || "").trim();
        career_totals.ip = ($("#t_ip")?.value || "").trim();
        career_totals.era = ($("#t_era")?.value || "").trim();
        career_totals.games = ($("#t_games_p")?.value || "").trim();
      }

      const overrideCareerWar = ($("#o_career_war")?.value || "").trim();
      const overridePeak7War = ($("#o_peak7_war")?.value || "").trim();

      await api("/api/career/save", {
        method: "POST",
        body: {
          name,
          draft_year: dy,
          team: ($("#cTeam")?.value || "").trim(),
          role,
          pos_code: ($("#cPos")?.value || "").trim().toUpperCase(),
          age: ($("#cAge")?.value || "").trim(),
          curr_pot: ($("#cPot")?.value || "").trim(),
          seasons,
          attrs: {},
          career_totals,
          career_war: overrideCareerWar || null,
          peak7_war: overridePeak7War || null,
        }
      });

      drawWarCharts(readSeasonsFromTable());
      persistFormsDebounced();
      MEM.playersList.ts = 0;
      toast("Career saved.");
      if (state.activeTab === "players") refreshPlayersTab();
      if (state.activeTab === "metrics") refreshMetricsTab();
    }, "Saving…").catch((e) => toast(e.message, "error"))
  );

  btnDeletePlayer?.addEventListener("click", () =>
    withBusy(btnDeletePlayer, async () => {
      const name = ($("#cName")?.value || "").trim();
      const dy = Number($("#cDraft")?.value || 0);
      if (!name || !dy) return toast("Enter Name + Draft Year.", "warn");

      const res = await api("/api/player/delete", { method: "POST", body: { name, draft_year: dy } });
      toast(res.deleted ? "Deleted." : "Not found.", res.deleted ? "" : "warn");
      MEM.playersList.ts = 0;
      if (state.activeTab === "players") refreshPlayersTab();
      if (state.activeTab === "metrics") refreshMetricsTab();
    }, "Deleting…").catch((e) => toast(e.message, "error"))
  );

  btnClearCareer?.addEventListener("click", () => {
    [
      "cName", "cDraft", "cTeam", "cPos", "cAge", "cPot",
      "t_hits", "t_hr", "t_rbi", "t_bb", "t_sb", "t_games",
      "t_so", "t_wins", "t_saves", "t_ip", "t_era", "t_games_p",
      "o_career_war", "o_peak7_war",
    ].forEach((id) => { const el = $("#" + id); if (el) el.value = ""; });

    setAwardsUI({});
    setMilestonesUI({});
    if (warTableBody) warTableBody.innerHTML = "";
    drawWarCharts([]);
    persistFormsDebounced();
    toast("Cleared Career.");
  });

  $("#warTable")?.addEventListener("input", debounce(() => drawWarCharts(readSeasonsFromTable()), 160));

  // ============================================================
  // HOF tab
  // ============================================================
  const btnHofOdds = $("#btnHofOdds");
  const btnRetire = $("#btnRetire");
  const btnClearHof = $("#btnClearHof");
  const btnPeerRefresh = $("#btnPeerRefresh");

  btnHofOdds?.addEventListener("click", () =>
    withBusy(btnHofOdds, async () => {
      const name = ($("#hName")?.value || "").trim();
      const dy = Number($("#hDraft")?.value || 0);
      if (!name || !dy) return toast("Enter Name + Draft Year.", "warn");

      const res = await api("/api/hof/odds", { method: "POST", body: { name, draft_year: dy } });
      const h = res.hof;

      $("#hofNow").textContent = (100 * h.odds_now_eventual).toFixed(1) + "%";
      $("#hofProj").textContent = (100 * h.odds_proj_eventual).toFixed(1) + "%";
      $("#hofFirst").textContent = (100 * h.odds_now_first_ballot).toFixed(1) + "%";
      $("#hofYears").textContent = h.now_expected_years_to_induct ? h.now_expected_years_to_induct.toFixed(2) : "—";
      $("#hofStrength").textContent = Number(h.strength_now).toFixed(2);

      $("#hofNotes").textContent =
        `Strength: WAR ${h.now_components.war_term.toFixed(2)}, ` +
        `Peak7 ${h.now_components.peak_term.toFixed(2)}, ` +
        `Awards ${h.now_components.aw_pts.toFixed(2)}, ` +
        `Milestones ${h.now_components.ms_pts.toFixed(2)}, ` +
        `Totals ${h.now_components.tot_pts.toFixed(2)}.`;

      drawBallotChart(h.official_path_now || []);
      const oc = h.official_outcome_now || {};
      $("#ballotOutcome").textContent = oc.inducted
        ? `Inducted in Year ${oc.year} at ${(100 * oc.final_pct).toFixed(1)}%`
        : (oc.fell_off
          ? `Fell off ballot in Year ${oc.year} (${(100 * oc.final_pct).toFixed(1)}%)`
          : "Not inducted in first 10 years (official path).");

      persistFormsDebounced();
      toast("HOF odds computed.");
      MEM.playersList.ts = 0;
      if (state.activeTab === "players") refreshPlayersTab();
      if (state.activeTab === "metrics") refreshMetricsTab();
    }, "Computing…").catch((e) => toast(e.message, "error"))
  );

  btnRetire?.addEventListener("click", () =>
    withBusy(btnRetire, async () => {
      const name = ($("#hName")?.value || "").trim();
      const dy = Number($("#hDraft")?.value || 0);
      if (!name || !dy) return toast("Enter Name + Draft Year.", "warn");

      const res = await api("/api/hof/retire_and_run", { method: "POST", body: { name, draft_year: dy } });
      drawBallotChart(res.path || []);
      $("#ballotOutcome").textContent = res.inducted
        ? `INDUCTED (official). Year ${res.outcome.year} at ${(100 * res.outcome.final_pct).toFixed(1)}%`
        : (res.outcome.fell_off
          ? `Fell off in Year ${res.outcome.year} (${(100 * res.outcome.final_pct).toFixed(1)}%)`
          : "Not inducted (official path).");

      toast(res.inducted ? "Inducted recorded." : "Retired run recorded.");
      MEM.playersList.ts = 0;
      if (state.activeTab === "players") refreshPlayersTab();
      if (state.activeTab === "metrics") refreshMetricsTab();
    }, "Running…").catch((e) => toast(e.message, "error"))
  );

  btnClearHof?.addEventListener("click", () => {
    ["hName", "hDraft"].forEach((id) => { const el = $("#" + id); if (el) el.value = ""; });
    $("#hofNow").textContent = "—";
    $("#hofProj").textContent = "—";
    $("#hofFirst").textContent = "—";
    $("#hofYears").textContent = "—";
    $("#hofStrength").textContent = "—";
    $("#hofNotes").textContent = "";
    $("#ballotOutcome").textContent = "—";
    safeDestroyChart("ballot");
    persistFormsDebounced();
    toast("Cleared HOF.");
  });

  btnPeerRefresh?.addEventListener("click", () =>
    withBusy(btnPeerRefresh, async () => {
      const role = ($("#peerRole")?.value || "").trim().toUpperCase();
      const pos = ($("#peerPos")?.value || "").trim().toUpperCase();
      const ageMin = ($("#peerAgeMin")?.value || "").trim();
      const ageMax = ($("#peerAgeMax")?.value || "").trim();

      const res = await api("/api/peers/summary", {
        method: "POST",
        body: {
          role: role || "",
          pos_code: pos || "",
          age_min: ageMin ? Number(ageMin) : null,
          age_max: ageMax ? Number(ageMax) : null,
        }
      });

      const peers = res.peers || [];
      $("#peerNote").textContent = `Peers loaded: ${peers.length} (click a point to load)`;

      const tName = ($("#hName")?.value || "").trim();
      const tDy = Number($("#hDraft")?.value || 0);
      const target = peers.find((p) => p.name === tName && Number(p.draft_year) === tDy);

      drawPeerChart(peers, target || null);
      toast("Peers refreshed.");
    }, "Loading…").catch((e) => toast(e.message, "error"))
  );

  // ============================================================
  // Inductees tab
  // ============================================================
  const btnIndFilter = $("#btnIndFilter");

  async function refreshInductees() {
    const role = ($("#indRole")?.value || "").trim().toUpperCase();
    const pos = ($("#indPos")?.value || "").trim().toUpperCase();
    const ageMin = ($("#indAgeMin")?.value || "").trim();
    const ageMax = ($("#indAgeMax")?.value || "").trim();

    const res = await api("/api/hof/inductees");
    let rows = res.inductees || [];

    rows = rows.filter((r) => {
      if (role && String(r.role || "").toUpperCase() !== role) return false;
      if (pos && String(r.pos_code || "").toUpperCase() !== pos) return false;
      const ageRet = r.career?.age_retired;
      if (ageMin && (ageRet == null || Number(ageRet) < Number(ageMin))) return false;
      if (ageMax && (ageRet == null || Number(ageRet) > Number(ageMax))) return false;
      return true;
    });

    const tb = $("#inducteesTable tbody");
    if (!tb) return;
    tb.innerHTML = "";

    for (const r of rows) {
      const tr = document.createElement("tr");
      const careerWar = r.career?.career_war ?? "";
      const votePct = r.ballot?.final_pct != null ? (100 * r.ballot.final_pct).toFixed(1) + "%" : "";
      const yrs = r.ballot?.years_on_ballot ?? "";
      tr.innerHTML = `
        <td>${esc(r.inducted_year)}</td>
        <td>${esc(r.name)} (${esc(r.draft_year)})</td>
        <td>${esc(r.team_history || "")}</td>
        <td>${esc(r.role || "")}</td>
        <td>${esc(r.years_played || "")}</td>
        <td>${esc(Number(careerWar).toFixed ? Number(careerWar).toFixed(1) : careerWar)}</td>
        <td>${esc(votePct)} / ${esc(yrs)}</td>
      `;
      tb.appendChild(tr);
    }
  }

  btnIndFilter?.addEventListener("click", () => refreshInductees().catch((e) => toast(e.message, "error")));

  // ============================================================
  // Active tab
  // ============================================================
  const btnRefreshActive = $("#btnRefreshActive");

  async function refreshActive() {
    const role = ($("#actRole")?.value || "").trim().toUpperCase();
    const pos = ($("#actPos")?.value || "").trim().toUpperCase();
    const ageMin = ($("#actAgeMin")?.value || "").trim();
    const ageMax = ($("#actAgeMax")?.value || "").trim();

    const res = await api("/api/hof/active", {
      method: "POST",
      body: {
        role: role || "",
        pos_code: pos || "",
        age_min: ageMin ? Number(ageMin) : null,
        age_max: ageMax ? Number(ageMax) : null,
      }
    });

    const tb = $("#activeTable tbody");
    if (!tb) return;
    tb.innerHTML = "";

    for (const r of (res.active || [])) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${esc(r.name)} (${esc(r.draft_year)})</td>
        <td>${esc(r.team || "")}</td>
        <td>${esc(r.age ?? "")}</td>
        <td>${esc(r.role || "")}</td>
        <td>${esc(r.pos_code || "")}</td>
        <td>${(100 * r.odds_now).toFixed(1)}%</td>
        <td>${(100 * r.odds_proj).toFixed(1)}%</td>
      `;
      tb.appendChild(tr);
    }
  }

  btnRefreshActive?.addEventListener("click", () =>
    withBusy(btnRefreshActive, refreshActive, "Refreshing…").catch((e) => toast(e.message, "error"))
  );

  // ============================================================
  // Snapshots (existing modal in HTML)
  // ============================================================
  const btnSaveSnap = $("#btnSaveSnap");
  const btnSaves = $("#btnSaves");
  const savesModal = $("#savesModal");
  const btnCloseSaves = $("#btnCloseSaves");
  const savesTableBody = $("#savesTable tbody");

  btnCloseSaves?.addEventListener("click", () => { if (savesModal) savesModal.style.display = "none"; });
  savesModal?.addEventListener("click", (e) => { if (e.target === savesModal) savesModal.style.display = "none"; });

  btnSaveSnap?.addEventListener("click", () =>
    withBusy(btnSaveSnap, async () => {
      const name = ($("#snapName")?.value || "").trim();
      const gd = (state.gameDate || ($("#gameDate")?.value || "")).trim();
      await api("/api/snapshot/save", { method: "POST", body: { game_date: gd, name } });
      toast("Snapshot saved.");
    }, "Saving…").catch((e) => toast(e.message, "error"))
  );

  btnSaves?.addEventListener("click", () =>
    withBusy(btnSaves, async () => {
      const res = await api("/api/snapshot/list");
      const snaps = res.snapshots || [];
      if (!savesTableBody) return;

      savesTableBody.innerHTML = "";
      for (const s of snaps) {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>${esc(s.snapshot_id)}</td>
          <td>${esc(s.game_date)}</td>
          <td>${esc(s.name || "")}</td>
          <td>${esc(s.created_at)}</td>
          <td><button class="btn secondary">Load</button></td>
        `;
        $("button", tr).addEventListener("click", async () => {
          await api("/api/snapshot/load", { method: "POST", body: { snapshot_id: s.snapshot_id } });
          toast("Snapshot loaded.");
          MEM.playersList.ts = 0;
          if (savesModal) savesModal.style.display = "none";
          await loadMeta();
          if (state.activeTab === "active") refreshActive();
          if (state.activeTab === "inductees") refreshInductees();
          if (state.activeTab === "players") refreshPlayersTab();
          if (state.activeTab === "metrics") refreshMetricsTab();
        });
        savesTableBody.appendChild(tr);
      }

      if (savesModal) savesModal.style.display = "";
    }, "Loading…").catch((e) => toast(e.message, "error"))
  );

  // ============================================================
  // Form persistence (save drafts)
  // ============================================================
  function readForm(ids) {
    const out = {};
    for (const id of ids) {
      const el = $("#" + id);
      if (!el) continue;
      if (el.type === "checkbox") out[id] = !!el.checked;
      else out[id] = el.value ?? "";
    }
    return out;
  }

  function writeForm(obj) {
    if (!obj) return;
    for (const [id, v] of Object.entries(obj)) {
      const el = $("#" + id);
      if (!el) continue;
      if (el.type === "checkbox") el.checked = !!v;
      else el.value = v ?? "";
    }
  }

  const persistFormsDebounced = debounce(() => {
    lsSet(LS.dev, readForm([
      "pName", "pDraft", "pRole", "pTeam", "pPos", "pAge", "pPot", "pPA", "pIP",
      "s_ba", "s_obp", "s_slg", "s_ops", "s_hr", "s_bb", "s_so", "s_sb", "s_hits",
      "p_era", "p_kbb", "p_whip", "p_hr9", "p_bb9", "p_h9", "p_sv", "p_bs", "p_hld",
      "a_con_l", "a_con_r", "a_pow_l", "a_pow_r", "a_vis", "a_vel", "a_ctl", "a_brk"
    ]));

    lsSet(LS.career, readForm([
      "cName", "cDraft", "cRole", "cTeam", "cPos", "cAge", "cPot",
      "t_hits", "t_hr", "t_rbi", "t_bb", "t_sb", "t_games",
      "t_so", "t_wins", "t_saves", "t_ip", "t_era", "t_games_p",
      "o_career_war", "o_peak7_war",
    ]));

    lsSet(LS.hof, readForm(["hName", "hDraft"]));
  }, 250);

  document.addEventListener("input", rafThrottle(() => persistFormsDebounced()));

  // ============================================================
  // Players tab — data + table rendering
  // ============================================================
  async function getPlayersList({ maxAgeMs = 15000 } = {}) {
    const now = Date.now();
    if (MEM.playersList.data && (now - MEM.playersList.ts) < maxAgeMs) return MEM.playersList.data;

    const res = await api("/api/players");
    MEM.playersList = { ts: now, data: res.players || [] };
    return MEM.playersList.data;
  }

  function parseNum(v) {
    if (v === null || v === undefined || v === "") return null;
    const x = Number(v);
    return Number.isFinite(x) ? x : null;
  }

  function parseIntMaybe(v) {
    if (v === null || v === undefined || v === "") return null;
    const x = parseInt(String(v), 10);
    return Number.isFinite(x) ? x : null;
  }

  function cmp(a, b) {
    if (a == null && b == null) return 0;
    if (a == null) return 1;
    if (b == null) return -1;
    if (typeof a === "number" && typeof b === "number") return a - b;
    return String(a).localeCompare(String(b));
  }

  function fmtPct(p) {
    if (p == null) return "";
    return (100 * Number(p)).toFixed(1) + "%";
  }

  function fmt1(x) {
    if (x == null) return "";
    return Number(x).toFixed(1);
  }

  function fmt2(x) {
    if (x == null) return "";
    return Number(x).toFixed(2);
  }

  function buildPlayersColumns() {
    // base columns + computed columns
    const cols = [
      { k: "name", label: "Name" },
      { k: "draft_year", label: "Draft" },
      { k: "team", label: "Team" },
      { k: "role", label: "Role" },
      { k: "pos_code", label: "Pos" },
      { k: "age", label: "Age" },
      { k: "curr_pot", label: "Pot" },
      { k: "updated_at", label: "Updated" },
      // computed
      { k: "career_war", label: "Career WAR" },
      { k: "peak7_war", label: "Peak7 WAR" },
      { k: "hof_now", label: "HOF Now" },
      { k: "hof_proj", label: "HOF Proj" },
    ];
    return cols;
  }

  function getComputedFor(p) {
    const k = keyOf(p.name, p.draft_year);
    return state.playersTab.computed[k] || null;
  }

  function setComputedFor(p, obj) {
    const k = keyOf(p.name, p.draft_year);
    state.playersTab.computed[k] = { ...(state.playersTab.computed[k] || {}), ...(obj || {}) };
  }

  function playersApplyFilters(players) {
    const st = state.playersTab;
    const q = (st.q || "").toLowerCase();
    const team = (st.team || "").toUpperCase();
    const role = (st.role || "").toUpperCase();
    const pos = (st.pos || "").toUpperCase();
    const ageMin = st.ageMin ? parseInt(st.ageMin, 10) : null;
    const ageMax = st.ageMax ? parseInt(st.ageMax, 10) : null;
    const potMin = st.minPot ? Number(st.minPot) : null;
    const potMax = st.maxPot ? Number(st.maxPot) : null;

    return (players || []).filter((p) => {
      if (q && !String(p.name || "").toLowerCase().includes(q)) return false;
      if (team && String(p.team || "").toUpperCase() !== team) return false;
      if (role && String(p.role || "").toUpperCase() !== role) return false;
      if (pos && String(p.pos_code || "").toUpperCase() !== pos) return false;

      const age = parseIntMaybe(p.age);
      if (ageMin != null && (age == null || age < ageMin)) return false;
      if (ageMax != null && (age == null || age > ageMax)) return false;

      const pot = parseNum(p.curr_pot);
      if (potMin != null && (pot == null || pot < potMin)) return false;
      if (potMax != null && (pot == null || pot > potMax)) return false;

      return true;
    });
  }

  function playersSort(list) {
    const st = state.playersTab;
    const k = st.sortKey;
    const dir = st.sortDir === "asc" ? 1 : -1;

    const getVal = (p) => {
      if (k === "career_war" || k === "peak7_war" || k === "hof_now" || k === "hof_proj") {
        const c = getComputedFor(p);
        return c ? c[k] : null;
      }
      return p[k];
    };

    list.sort((a, b) => dir * cmp(getVal(a), getVal(b)));
    return list;
  }

  async function renderPlayersTable() {
    const panel = tabMap.players;
    if (!panel) return;

    const players = await getPlayersList({ maxAgeMs: 15000 });
    let list = playersApplyFilters(players);
    list = playersSort(list);

    const lim = clamp(Number(state.playersTab.limit || 200), 1, 2000);
    list = list.slice(0, lim);

    // render head (sortable)
    const head = $("#playersHead", panel);
    const body = $("#playersBody", panel);
    const note = $("#plNote", panel);
    if (!head || !body) return;

    const cols = buildPlayersColumns();

    // Signature to avoid redraw churn
    const sig = JSON.stringify([
      state.playersTab.q, state.playersTab.team, state.playersTab.role, state.playersTab.pos,
      state.playersTab.ageMin, state.playersTab.ageMax, state.playersTab.minPot, state.playersTab.maxPot,
      state.playersTab.sortKey, state.playersTab.sortDir, lim,
      list.map((p) => [p.name, p.draft_year, p.updated_at, getComputedFor(p)?.career_war ?? null, getComputedFor(p)?.hof_now ?? null])
    ]);
    if (sig === state.playersTab.lastRenderSig) return;
        state.playersTab.lastRenderSig = sig;

    head.innerHTML = "";
    for (const col of cols) {
      const th = document.createElement("th");
      th.style.cursor = "pointer";
      th.textContent = col.label;
      th.title = "Click to sort";
      th.addEventListener("click", () => {
        if (state.playersTab.sortKey === col.k) {
          state.playersTab.sortDir = (state.playersTab.sortDir === "asc") ? "desc" : "asc";
        } else {
          state.playersTab.sortKey = col.k;
          state.playersTab.sortDir = (col.k === "name") ? "asc" : "desc";
        }
        lsSet(LS.players, { ...state.playersTab, computed: {} });
        renderPlayersTable().catch(() => {});
      });
      head.appendChild(th);
    }
    // action col
    const thAct = document.createElement("th");
    thAct.textContent = "";
    head.appendChild(thAct);

    body.innerHTML = "";
    for (const p of list) {
      const tr = document.createElement("tr");
      const c = getComputedFor(p) || {};
      const rowVals = {
        ...p,
        career_war: c.career_war ?? null,
        peak7_war: c.peak7_war ?? null,
        hof_now: c.hof_now ?? null,
        hof_proj: c.hof_proj ?? null,
      };

      const td = (html) => {
        const x = document.createElement("td");
        x.innerHTML = html;
        return x;
      };

      for (const col of cols) {
        let v = rowVals[col.k];
        if (col.k === "hof_now" || col.k === "hof_proj") v = fmtPct(v);
        else if (col.k === "career_war" || col.k === "peak7_war") v = fmt1(v);
        tr.appendChild(td(esc(v ?? "")));
      }

      const act = document.createElement("td");
      act.innerHTML = `<button class="btn secondary" data-load="1">Load</button>`;
      $("button[data-load]", act).addEventListener("click", async (e) => {
        e.stopPropagation();
        await loadPlayerIntoActiveTab(p.name, p.draft_year);
      });
      tr.appendChild(act);

      tr.addEventListener("dblclick", async () => {
        // If currently in players tab, double-click loads into last non-players tab if possible
        const last = lsGet(LS.tab, "dev");
        const fallback = (last && last !== "players" && last !== "metrics") ? last : "dev";
        setTab(fallback);
        await loadPlayerIntoActiveTab(p.name, p.draft_year);
      });

      body.appendChild(tr);
    }

    const shown = list.length;
    note && (note.textContent = `Showing ${shown} player(s). Click headers to sort. "Compute" fills computed columns (best-effort).`);

    // Kick off background enrichment for visible rows if missing (non-blocking)
    schedulePlayersEnrichment(list);
  }

  const schedulePlayersEnrichment = debounce((visibleList) => {
    const st = state.playersTab;
    for (const p of visibleList) {
      const k = keyOf(p.name, p.draft_year);
      const c = st.computed[k];
      // If we already have all computed fields, skip
      if (c && ["career_war","peak7_war","hof_now","hof_proj"].every((x) => c[x] != null)) continue;
      if (st.pending.has(k)) continue;

      st.pending.add(k);
      // Fire-and-forget: compute minimal summary
      computeOnePlayerSummary(p).then((obj) => {
        if (obj) setComputedFor(p, obj);
      }).catch(() => {})
        .finally(() => {
          st.pending.delete(k);
          // Update table with debounce to avoid churn
          renderPlayersTable().catch(() => {});
        });
    }
  }, 220);

  async function computeOnePlayerSummary(p) {
    // Best-effort: use /api/player/get to get seasons and totals,
    // and /api/hof/odds to get odds and war terms if available.
    const name = p.name;
    const dy = Number(p.draft_year || 0);
    if (!name || !dy) return null;

    const out = {};
    try {
      const res = await api("/api/player/get", { method: "POST", body: { name, draft_year: dy } });
      if (res?.career_totals) {
        // If backend provides override totals, prefer those (and seasons)
        const tot = res.career_totals || {};
        if (tot._override_career_war != null) out.career_war = Number(tot._override_career_war);
        if (tot._override_peak7_war != null) out.peak7_war = Number(tot._override_peak7_war);
      }
      if (res?.seasons && (!Number.isFinite(out.career_war) || !Number.isFinite(out.peak7_war))) {
        const seasons = (res.seasons || [])
          .filter((s) => s && s.season_year && Number(s.season_year) > 0)
          .sort((a, b) => Number(a.season_year) - Number(b.season_year));

        const wars = seasons.map((s) => Number(s.war || 0));
        if (!Number.isFinite(out.career_war)) {
          const cw = wars.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
          out.career_war = cw;
        }
        if (!Number.isFinite(out.peak7_war)) {
          // peak7: best 7-season sum
          if (wars.length <= 7) out.peak7_war = wars.reduce((a, b) => a + b, 0);
          else {
            // compute max sum over any 7 seasons
            let best = -1e9;
            for (let i = 0; i <= wars.length - 7; i++) {
              const s = wars.slice(i, i + 7).reduce((a, b) => a + b, 0);
              if (s > best) best = s;
            }
            out.peak7_war = best;
          }
        }
      }
    } catch {
      // ignore
    }

    try {
      const hof = await api("/api/hof/odds", { method: "POST", body: { name, draft_year: dy } });
      const h = hof?.hof;
      if (h) {
        // store percent as fraction in [0,1]
        out.hof_now = Number(h.odds_now_eventual);
        out.hof_proj = Number(h.odds_proj_eventual);

        // if h gives components and we don't have wars, derive a hint (not required)
        // But keep what we computed above.
      }
    } catch {
      // ignore
    }

    // sanitize
    if (out.career_war != null) out.career_war = Number(out.career_war);
    if (out.peak7_war != null) out.peak7_war = Number(out.peak7_war);
    if (out.hof_now != null) out.hof_now = clamp(Number(out.hof_now), 0, 1);
    if (out.hof_proj != null) out.hof_proj = clamp(Number(out.hof_proj), 0, 1);

    return out;
  }

  async function refreshPlayersTab() {
    // restore saved filters if first time
    const saved = lsGet(LS.players, null);
    if (saved && !tabMap.players?.dataset?.restored) {
      Object.assign(state.playersTab, { ...saved, computed: state.playersTab.computed || {} });
      const panel = tabMap.players;
      panel.dataset.restored = "1";
      $("#plQ", panel) && ($("#plQ", panel).value = state.playersTab.q || "");
      $("#plTeam", panel) && ($("#plTeam", panel).value = state.playersTab.team || "");
      $("#plRole", panel) && ($("#plRole", panel).value = state.playersTab.role || "");
      $("#plPos", panel) && ($("#plPos", panel).value = state.playersTab.pos || "");
      $("#plAgeMin", panel) && ($("#plAgeMin", panel).value = state.playersTab.ageMin || "");
      $("#plAgeMax", panel) && ($("#plAgeMax", panel).value = state.playersTab.ageMax || "");
      $("#plPotMin", panel) && ($("#plPotMin", panel).value = state.playersTab.minPot || "");
      $("#plPotMax", panel) && ($("#plPotMax", panel).value = state.playersTab.maxPot || "");
      $("#plSortKey", panel) && ($("#plSortKey", panel).value = state.playersTab.sortKey || "updated_at");
      $("#plSortDir", panel) && ($("#plSortDir", panel).value = state.playersTab.sortDir || "desc");
      $("#plLimit", panel) && ($("#plLimit", panel).value = String(state.playersTab.limit || 200));
    }

    MEM.playersList.ts = 0; // force refresh
    await getPlayersList({ maxAgeMs: 0 });
    await renderPlayersTable();
    toast("Players refreshed.");
  }

  async function computePlayersEnrichment() {
    const panel = tabMap.players;
    if (!panel) return;

    const players = await getPlayersList({ maxAgeMs: 0 });
    let list = playersApplyFilters(players);
    list = playersSort(list);
    list = list.slice(0, clamp(Number(state.playersTab.limit || 200), 1, 500)); // compute cap

    const note = $("#plComputeNote", panel);
    if (note) note.textContent = "Computing summaries…";

    // compute in small batches to keep UI responsive
    const batchSize = 6;
    let done = 0;
    for (let i = 0; i < list.length; i += batchSize) {
      const batch = list.slice(i, i + batchSize);
      await Promise.all(batch.map(async (p) => {
        const obj = await computeOnePlayerSummary(p);
        if (obj) setComputedFor(p, obj);
      }));
      done += batch.length;
      if (note) note.textContent = `Computed ${done}/${list.length}…`;
      await new Promise((r) => setTimeout(r, 0));
      await renderPlayersTable();
    }

    if (note) note.textContent = `Computed ${done}/${list.length}.`;
    toast("Computed columns updated.");
  }

  // ============================================================
  // Metrics tab — timeline charts (best-effort)
  // ============================================================
  function movingAverage(points, win) {
    if (!win || win <= 1) return points;
    const out = [];
    for (let i = 0; i < points.length; i++) {
      const a = Math.max(0, i - (win - 1));
      const slice = points.slice(a, i + 1);
      const ys = slice.map((p) => p.y).filter((y) => Number.isFinite(y));
      const y = ys.length ? ys.reduce((s, v) => s + v, 0) / ys.length : null;
      out.push({ x: points[i].x, y });
    }
    return out;
  }

  function withinWindow(points, days) {
    if (!points.length) return points;
    if (!days || days >= 99999) return points;
    const ms = days * 86400000;
    const tMax = points[points.length - 1].x;
    const tMin = tMax - ms;
    return points.filter((p) => p.x >= tMin);
  }

  async function fetchDevHistory(name, dy) {
    // Optional endpoint support:
    // - /api/dev/history?name=&draft_year=  OR
    // - /api/dev/history (POST)
    // Fallback: use /api/dev/last only (single point)
    try {
      // try GET
      const qs = new URLSearchParams({ name, draft_year: String(dy) });
      const r = await api("/api/dev/history?" + qs.toString());
      if (r && Array.isArray(r.history)) return r.history;
    } catch {}
    try {
      const r = await api("/api/dev/history", { method: "POST", body: { name, draft_year: dy } });
      if (r && Array.isArray(r.history)) return r.history;
    } catch {}

    // fallback single record
    try {
      const r = await api("/api/dev/last", { method: "POST", body: { name, draft_year: dy } });
      if (r?.has_last && r?.last) {
        return [r.last];
      }
    } catch {}
    return [];
  }

  async function fetchHofHistory(name, dy) {
    // Optional endpoint support:
    // - /api/hof/history?name=&draft_year=
    // Fallback: none (we can sample "now" only)
    try {
      const qs = new URLSearchParams({ name, draft_year: String(dy) });
      const r = await api("/api/hof/history?" + qs.toString());
      if (r && Array.isArray(r.history)) return r.history;
    } catch {}
    try {
      const r = await api("/api/hof/history", { method: "POST", body: { name, draft_year: dy } });
      if (r && Array.isArray(r.history)) return r.history;
    } catch {}

    // fallback: single current odds
    try {
      const r = await api("/api/hof/odds", { method: "POST", body: { name, draft_year: dy } });
      const h = r?.hof;
      if (h) {
        const gd = state.gameDate || ($("#gameDate")?.value || "");
        return [{
          run_game_date: gd,
          odds_now_eventual: h.odds_now_eventual,
          odds_proj_eventual: h.odds_proj_eventual,
          strength_now: h.strength_now,
        }];
      }
    } catch {}
    return [];
  }

  function toTime(x) {
    // accepts YYYY-MM-DD or ISO; returns ms
    const s = String(x || "").trim();
    if (!s) return null;
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }

  function ensureMetricsCharts() {
    const main = $("#mxChartMain");
    const aux = $("#mxChartAux");
    if (!main || !aux || !window.Chart) return false;
    // wrappers are already fixed-height in injected HTML via data-chartwrap,
    // but for safety:
    ensureChartWrap(main, 320);
    ensureChartWrap(aux, 220);
    return true;
  }

  function chartLine(canvas, label, points, { yMin = null, yMax = null, isPct = false } = {}) {
    if (!canvas || !window.Chart) return null;
    const labels = points.map((p) => new Date(p.x).toLocaleDateString());
    const data = points.map((p) => p.y == null ? null : (isPct ? (100 * p.y) : p.y));

    return new Chart(canvas.getContext("2d"), {
      type: "line",
      data: { labels, datasets: [{ label, data, tension: 0.2 }] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        spanGaps: true,
        scales: {
          y: {
            ...(yMin != null ? { min: yMin } : {}),
            ...(yMax != null ? { max: yMax } : {}),
          }
        },
        plugins: { legend: { display: true } }
      }
    });
  }

  async function refreshMetricsTab() {
    const panel = tabMap.metrics;
    if (!panel) return;

    // restore saved settings once
    const saved = lsGet(LS.metrics, null);
    if (saved && !panel.dataset.restored) {
      Object.assign(state.metricsTab, saved);
      panel.dataset.restored = "1";
      $("#mxMetric", panel) && ($("#mxMetric", panel).value = state.metricsTab.metric || "hof_now");
      $("#mxSmooth", panel) && ($("#mxSmooth", panel).value = String(state.metricsTab.smoothing || 0));
      $("#mxWindow", panel) && ($("#mxWindow", panel).value = String(state.metricsTab.windowDays || 3650));
      const sel = state.metricsTab.selected || { name: "", draft_year: 0 };
      if (sel.name && sel.draft_year) {
        $("#mxPlayerLabel") && ($("#mxPlayerLabel").textContent = `${sel.name} (${sel.draft_year})`);
      }
    }

    const { name, draft_year } = state.metricsTab.selected || {};
    const lbl = $("#mxPlayerLabel");
    if (!name || !draft_year) {
      lbl && (lbl.textContent = "None selected");
      $("#mxNote") && ($("#mxNote").textContent = "Pick a player to view timelines.");
      safeDestroyChart("metricsMain");
      safeDestroyChart("metricsAux");
      return;
    }

    lbl && (lbl.textContent = `${name} (${draft_year})`);
    $("#mxPlayerKey") && ($("#mxPlayerKey").textContent = "");

    if (!ensureMetricsCharts()) return;

    // fetch histories
    const [devHist, hofHist, getRes] = await Promise.all([
      fetchDevHistory(name, draft_year),
      fetchHofHistory(name, draft_year),
      api("/api/player/get", { method: "POST", body: { name, draft_year } }).catch(() => null),
    ]);

    // Build point series
    const metric = state.metricsTab.metric;
    const smooth = Number(state.metricsTab.smoothing || 0);
    const winDays = Number(state.metricsTab.windowDays || 3650);

    const pointsMain = [];
    const pointsAux = [];

    // dev history: potential & delta
    for (const r of (devHist || [])) {
      const t = toTime(r.run_game_date || r.game_date || r.created_at);
      if (!t) continue;
      const pot = parseNum(r.new_pot ?? r.curr_pot ?? r.pot ?? null);
      const delta = parseNum(r.delta ?? null);
      if (metric === "curr_pot" && pot != null) pointsMain.push({ x: t, y: pot });
      if (metric === "dev_delta" && delta != null) pointsMain.push({ x: t, y: delta });
      // Aux: show opposite dev series if meaningful
      if (pot != null) pointsAux.push({ x: t, y: pot });
    }

    // hof history: odds now/proj
    for (const r of (hofHist || [])) {
      const t = toTime(r.run_game_date || r.game_date || r.created_at);
      if (!t) continue;
      const nowOdds = parseNum(r.odds_now_eventual ?? r.odds_now ?? null);
      const projOdds = parseNum(r.odds_proj_eventual ?? r.odds_proj ?? null);
      if (metric === "hof_now" && nowOdds != null) pointsMain.push({ x: t, y: clamp(nowOdds, 0, 1) });
      if (metric === "hof_proj" && projOdds != null) pointsMain.push({ x: t, y: clamp(projOdds, 0, 1) });
      // Aux: always show HOF now when not main
      if (nowOdds != null) pointsAux.push({ x: t, y: clamp(nowOdds, 0, 1) });
    }

    // war points: from seasons (career/peak7 as step function by year)
    if (metric === "career_war" || metric === "peak7_war") {
      const seasons = (getRes?.seasons || [])
        .filter((s) => s && s.season_year)
        .sort((a, b) => Number(a.season_year) - Number(b.season_year));

      if (seasons.length) {
        const wars = seasons.map((s) => Number(s.war || 0));
        // cumulative
        let cum = 0;
        for (let i = 0; i < seasons.length; i++) {
          cum += (Number.isFinite(wars[i]) ? wars[i] : 0);
          const y = seasons[i].season_year;
          const t = Date.parse(`${y}-12-31`);
          if (!Number.isFinite(t)) continue;
          if (metric === "career_war") pointsMain.push({ x: t, y: cum });
        }

        if (metric === "peak7_war") {
          for (let i = 0; i < seasons.length; i++) {
            const y = seasons[i].season_year;
            const t = Date.parse(`${y}-12-31`);
            if (!Number.isFinite(t)) continue;
            const sliceStart = Math.max(0, i - 6);
            const peak = wars.slice(sliceStart, i + 1).reduce((a, b) => a + b, 0);
            pointsMain.push({ x: t, y: peak });
          }
        }

        // Aux: show WAR cumulative even when not main
        if (seasons.length) {
          let cum2 = 0;
          for (let i = 0; i < seasons.length; i++) {
            cum2 += (Number.isFinite(wars[i]) ? wars[i] : 0);
            const y = seasons[i].season_year;
            const t = Date.parse(`${y}-12-31`);
            if (!Number.isFinite(t)) continue;
            pointsAux.push({ x: t, y: cum2 });
          }
        }
      }
    }

    // sort & window
    pointsMain.sort((a, b) => a.x - b.x);
    pointsAux.sort((a, b) => a.x - b.x);

    const mainWin = withinWindow(pointsMain, winDays);
    const auxWin = withinWindow(pointsAux, winDays);

    const mainSm = movingAverage(mainWin, smooth);
    const auxSm = movingAverage(auxWin, smooth);

    // draw
    safeDestroyChart("metricsMain");
    safeDestroyChart("metricsAux");

    const mainCanvas = $("#mxChartMain");
    const auxCanvas = $("#mxChartAux");

    let mainLabel = "";
    let mainIsPct = false;
    let mainYMin = null;
    let mainYMax = null;

    if (metric === "hof_now") { mainLabel = "HOF Odds (Now)"; mainIsPct = true; mainYMin = 0; mainYMax = 100; }
    else if (metric === "hof_proj") { mainLabel = "HOF Odds (Projected)"; mainIsPct = true; mainYMin = 0; mainYMax = 100; }
    else if (metric === "curr_pot") { mainLabel = "Potential"; mainYMin = 0; mainYMax = 99; }
    else if (metric === "dev_delta") { mainLabel = "Development Delta"; }
    else if (metric === "career_war") { mainLabel = "Career WAR"; }
    else if (metric === "peak7_war") { mainLabel = "Peak7 WAR"; }
    else { mainLabel = metric; }

    state.charts.metricsMain = chartLine(mainCanvas, mainLabel, mainSm, { yMin: mainYMin, yMax: mainYMax, isPct: mainIsPct });

    // Aux label logic
    let auxLabel = "Aux";
    let auxIsPct = false;
    let auxYMin = null;
    let auxYMax = null;

    if (metric === "hof_now" || metric === "hof_proj") {
      auxLabel = "Potential (Dev History)";
      auxIsPct = false;
      auxYMin = 0; auxYMax = 99;
      // For odds main, try showing potential aux; filter to only pot points
      const potOnly = auxSm.filter((p) => Number.isFinite(p.y) && p.y > 1.01); // potential values >1
      state.charts.metricsAux = chartLine(auxCanvas, auxLabel, potOnly, { yMin: auxYMin, yMax: auxYMax, isPct: auxIsPct });
    } else {
      auxLabel = "HOF Odds (Now)";
      auxIsPct = true;
      auxYMin = 0; auxYMax = 100;
      const oddsOnly = auxSm.filter((p) => p.y != null && p.y <= 1.01);
      state.charts.metricsAux = chartLine(auxCanvas, auxLabel, oddsOnly, { yMin: auxYMin, yMax: auxYMax, isPct: auxIsPct });
    }

    const note = $("#mxNote");
    if (note) {
      const mainN = mainWin.length;
      const auxN = auxWin.length;
      note.textContent = `Main points: ${mainN} • Aux points: ${auxN} • Smoothing: ${smooth || 0} • Window: ${winDays >= 99999 ? "All" : (winDays/365).toFixed(1) + "y"}`;
    }
  }

  // ============================================================
  // Inject new tabs & wire base tabs
  // ============================================================
  // Rewire existing tab buttons now (in case we appended new ones)
  wireTabButtons();

  // After injecting new tabs, rewire again
  function initTabs() {
    injectNewTabsAndPanels();
    wireTabButtons();
  }

  // ============================================================
  // Init (existing app init)
  // ============================================================
  async function init() {
    // Inject new tabs/panels
    initTabs();

    // Restore tab
    const savedTab = lsGet(LS.tab, "dev");
    setTab(savedTab && tabMap[savedTab] ? savedTab : "dev");

    // Awards UI
    renderAwardsUI();

    // Inject enhancements
    injectFindButtons();

    // Smart inputs
    wireSmartInputs();

    // Load meta date
    await loadMeta();

    // Restore drafts
    writeForm(lsGet(LS.dev, null));
    writeForm(lsGet(LS.career, null));
    writeForm(lsGet(LS.hof, null));

    // Role visibility after restore
    applyRoleVisibility($("#pRole")?.value || "H", "dev");
    applyRoleVisibility($("#cRole")?.value || "H", "career");

    // last-dev note hooks
    $("#pName")?.addEventListener("blur", refreshLastDevNote);
    $("#pDraft")?.addEventListener("blur", refreshLastDevNote);

    // initial charts state from table (if restored)
    drawWarCharts(readSeasonsFromTable());

    // Restore Players/Metrics state
    const ps = lsGet(LS.players, null);
    if (ps) Object.assign(state.playersTab, { ...ps, computed: state.playersTab.computed || {} });

    const ms = lsGet(LS.metrics, null);
    if (ms) Object.assign(state.metricsTab, ms);

    // If currently on injected tabs, render them
    if (state.activeTab === "players") await refreshPlayersTab();
    if (state.activeTab === "metrics") await refreshMetricsTab();

    toast("Ready.");
  }

  init().catch((e) => toast(e.message, "error"));
})();
