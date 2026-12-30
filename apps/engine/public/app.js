const $ = (selector) => document.querySelector(selector);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const PIN_LIMIT = 4;
const FOLLOW_PX = 64;
const DIFF_CELL_LIMIT = 2_000_000;
const DIFF_TOO_BIG = "This change is too large for a line diff. Open the file in File view instead.";
const MISSION_ACTIVE = new Set(["running", "waiting"]);
const MISSION_STOPPABLE = new Set(["running", "waiting", "paused"]);
const MISSION_RESUMABLE = new Set(["paused", "stopped", "stuck", "exhausted", "failed"]);
const MISSION_LABELS = {
  running: "running",
  waiting: "waiting",
  done: "done",
  stuck: "stuck",
  exhausted: "out of rounds",
  paused: "paused",
  stopped: "stopped",
  failed: "failed",
};
const SKILL_SOURCES = { official: "built in", "third-party": "third party", ecc: "ecc", user: "user", project: "project" };
const SKILL_PAGE = 50;
/** The model name that stands for "use my order" (the same as AUTO in the engine). */
const AUTO = "auto";
const ORDER_MAX = 12;
const SEND_TIMEOUT_MS = 20000;
const SKELETON_DELAY_MS = 150;
const PREFETCH_DELAY_MS = 80;
const UNDO_MS = 6000;
const reducedMotion = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

function newKey() {
  if (window.crypto?.randomUUID) return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function loadPinnedSkills() {
  try {
    const value = JSON.parse(localStorage.getItem("infaix_pinned_skills") || "[]");
    return Array.isArray(value) ? value.filter((id) => typeof id === "string").slice(0, PIN_LIMIT) : [];
  } catch {
    return [];
  }
}

const state = {
  token: "",
  sessions: [],
  current: null,
  settings: null,
  models: [],
  order: [],
  orderTrying: "",
  orderSaid: null,
  restingText: "",
  providers: [],
  approvals: [],
  approvalShownAt: 0,
  deciding: false,
  usage: [],
  source: null,
  runs: new Set(),
  stopping: new Set(),
  todos: [],
  contextBySession: {},
  commands: [],
  paletteOpen: false,
  paletteFocused: -1,
  projectRoot: "",
  projectId: "",
  filePath: "",
  mentionOpen: false,
  providerNotes: {},
  usageSummary: null,
  changes: [],
  openTabs: [],
  editorMode: "file",
  activeChange: "",
  live: null,
  liveText: "",
  livePending: 0,
  missions: [],
  missionsError: "",
  skills: [],
  skillsError: "",
  pinned: loadPinnedSkills(),
  skillsStale: "",
  skillSource: "all",
  skillLimit: SKILL_PAGE,
  transcripts: new Map(),
  pending: [],
  sendAttempt: null,
  missionAttempt: null,
  refreshing: new Set(),
  pickerProvider: "",
  picker: { last: null, pending: null },
  undo: null,
  cmdk: { items: [], index: 0, returnTo: null, open: false },
  prefetchTimer: 0,
};

const CODE_PANE_TOOLS = new Set(["write", "edit", "multi_edit", "read", "bash", "ls"]);

function clearEmptyState(container) {
  container.querySelector(".empty-state")?.remove();
}

function setEmptyState(container, text) {
  container.replaceChildren(el("p", "empty-state muted", text));
}

function errorBlock(message, retry) {
  const card = el("div", "card");
  card.setAttribute("role", "alert");
  card.append(el("div", null, message));
  const button = el("button", "small", "Retry");
  button.type = "button";
  button.onclick = () => void retry();
  card.append(button);
  return card;
}

const THEMES = ["brand", "sky", "studio", "ocean", "tree", "city", "cyberpunk", "gaming"];

function normalizeTheme(name) {
  if (name === "hermes") return "brand";
  return THEMES.includes(name) ? name : "brand";
}

function formatTokens(n) {
  return Number(n || 0).toLocaleString();
}

function formatCost(n) {
  return `$${Number(n || 0).toFixed(4)}`;
}

function periodLine(period) {
  if (!period) return "No usage yet.";
  return `${formatTokens(period.tokens)} tokens · ${formatCost(period.costUsd)}`;
}

function applyTheme(name) {
  const theme = normalizeTheme(name);
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("infaix_theme", theme);
  const select = $("#themeSelect");
  if (select) select.value = theme;
}

function setEditorMode(mode) {
  state.editorMode = mode === "diff" ? "diff" : "file";
  $("#viewFileBtn").classList.toggle("active", state.editorMode === "file");
  $("#viewDiffBtn").classList.toggle("active", state.editorMode === "diff");
  $("#viewFileBtn").setAttribute("aria-pressed", state.editorMode === "file" ? "true" : "false");
  $("#viewDiffBtn").setAttribute("aria-pressed", state.editorMode === "diff" ? "true" : "false");
  $("#codePane").classList.toggle("hidden", state.editorMode !== "file");
  $("#diffView").classList.toggle("hidden", state.editorMode !== "diff");
}

function rememberTab(path) {
  if (!path) return;
  if (!state.openTabs.includes(path)) state.openTabs.push(path);
  const tabs = $("#editorTabs");
  tabs.replaceChildren();
  for (const tabPath of state.openTabs) {
    const selected = tabPath === path;
    const button = el("button", `editor-tab${selected ? " active" : ""}`, tabPath);
    button.type = "button";
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", selected ? "true" : "false");
    button.onclick = () => void previewFile(tabPath).catch((err) => toast(err.message, true));
    tabs.append(button);
  }
}

function resetCodePane() {
  const pane = $("#codePane");
  if (!pane) return;
  pane.textContent = "No file output yet.";
  pane.classList.add("is-empty");
  pane.classList.remove("is-fail");
  $("#editorTabs").replaceChildren(el("p", "empty-state muted", "Open a file, or pick a change to compare before and after."));
  state.openTabs = [];
  $("#diffBefore").textContent = "No change selected.";
  $("#diffAfter").textContent = "No change selected.";
}

function showCodePane(name, output, ok) {
  if (!CODE_PANE_TOOLS.has(name)) return;
  const pane = $("#codePane");
  if (!pane) return;
  setEditorMode("file");
  pane.classList.remove("is-empty");
  pane.classList.toggle("is-fail", ok === false);
  pane.textContent = output ? `${name}\n${output}` : name;
}

function setSelectedTab(tabs, selected) {
  for (const tab of tabs) {
    const on = tab.dataset.tab === selected || tab.dataset.rail === selected;
    tab.classList.toggle("active", on);
    tab.setAttribute("aria-selected", on ? "true" : "false");
    tab.tabIndex = on ? 0 : -1;
  }
}

function showTab(name) {
  showRail("tools");
  setSelectedTab(document.querySelectorAll(".tabs [data-tab]"), name);
  document.querySelectorAll(".tab-body").forEach((panel) => panel.classList.toggle("hidden", panel.dataset.panel !== name));
  if (name === "missions") void refreshMissions();
  if (name === "skills") void refreshSkills();
  if (name === "models") {
    state.orderSaid = null; // a fresh look at the order does not show a note from an old try
    void refreshOrder();
  }
}

function showRail(name) {
  document.body.classList.remove("explorer-collapsed");
  $("#toggleExplorer").setAttribute("aria-pressed", "false");
  $("#toggleExplorer").textContent = "Hide side";
  setSelectedTab(document.querySelectorAll(".activity [data-rail]"), name);
  $("#filesRail").classList.toggle("hidden", name !== "files");
  $("#sessionsRail").classList.toggle("hidden", name !== "sessions");
  $("#changesRail").classList.toggle("hidden", name !== "changes");
  $("#toolsRail").classList.toggle("hidden", name !== "tools");
  if (name === "changes") void refreshChanges().catch((err) => toast(err.message, true));
  if (name === "tools") void refreshUsage().catch(() => undefined);
}

function setProjectRoot(root) {
  state.projectRoot = root || "";
  const input = $("#projectPath");
  if (input) input.value = state.projectRoot;
  if (state.projectRoot) sessionStorage.setItem("infaix_project", state.projectRoot);
  const label = $("#filesRootLabel");
  if (label) {
    const parts = state.projectRoot.replace(/\\/g, "/").split("/").filter(Boolean);
    label.textContent = parts[parts.length - 1] || "Files";
  }
}

function tokenFromUrl() {
  const url = new URL(location.href);
  const queryToken = url.searchParams.get("token");
  if (queryToken) {
    sessionStorage.setItem("infaix_token", queryToken);
    url.searchParams.delete("token");
    history.replaceState(null, "", url);
    return queryToken;
  }
  if (location.hash.startsWith("#token=")) {
    const hashToken = location.hash.slice(7);
    sessionStorage.setItem("infaix_token", hashToken);
    history.replaceState(null, "", location.pathname + location.search);
    return hashToken;
  }
  return sessionStorage.getItem("infaix_token") || "";
}

function showTokenGate(message) {
  $("#tokenGate").classList.remove("hidden");
  if (message) $("#tokenInput").placeholder = message;
  setEmptyState($("#sessionList"), "Connect with the engine token to load sessions.");
  $("#tokenInput").focus();
}

function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast${isError ? " error" : ""}`;
  node.setAttribute("role", isError ? "alert" : "status");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), 4000);
}

async function req(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers: { "content-type": "application/json", authorization: `Bearer ${state.token}`, ...(options.headers || {}) },
    });
  } catch (err) {
    // Network failure or timeout: the request may or may not have reached the engine.
    const failure = new Error(err?.name === "AbortError" ? "The engine did not answer in time." : "Cannot reach the engine.");
    failure.network = true;
    throw failure;
  }
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: { message: text } };
  }
  if (response.status === 401) {
    showTokenGate("Token rejected. Paste the current token.");
    throw new Error("unauthorized");
  }
  if (!response.ok) {
    const failure = new Error(data?.error?.message || `request failed (${response.status})`);
    failure.status = response.status;
    failure.details = data?.error?.details;
    throw failure;
  }
  return data;
}

function setStatus(status, label) {
  const node = $("#engineStatus");
  node.className = `status ${status}`;
  node.textContent = label || status;
}

// Loading helpers. A region shows skeleton rows only after 150 ms and only when it has no data yet.
function startLoading(region, kind, hasData, count = 4) {
  region.setAttribute("aria-busy", "true");
  let timer = 0;
  if (!hasData) {
    timer = setTimeout(() => {
      region.replaceChildren(...skeletonRows(kind, count));
    }, SKELETON_DELAY_MS);
  }
  return () => {
    clearTimeout(timer);
    region.setAttribute("aria-busy", "false");
  };
}

function skeletonRows(kind, count) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const row = el("div", `skeleton skeleton-${kind}`);
    row.setAttribute("aria-hidden", "true");
    row.append(el("span", "sk-line sk-wide"));
    row.append(el("span", "sk-line sk-narrow"));
    rows.push(row);
  }
  return rows;
}

// Stale-while-revalidate: the "Refreshing" badge shows while any refresh runs.
function setRefreshing(key, on) {
  if (on) state.refreshing.add(key);
  else state.refreshing.delete(key);
  $("#refreshing").classList.toggle("hidden", state.refreshing.size === 0);
}

// A failed refresh keeps the old data and says so inside the region.
function setStaleNote(region, message) {
  region.querySelector(".stale-note")?.remove();
  if (!message) return;
  const note = el("p", "stale-note", `Showing saved data. Refresh failed: ${message}`);
  note.setAttribute("role", "status");
  region.prepend(note);
}

function withTransition(change) {
  if (!document.startViewTransition || reducedMotion.matches) {
    change();
    return;
  }
  document.startViewTransition(change);
}

// Undo toast: shown for at least 6 s after an action that removed or hid something.
function showUndo(message, undo) {
  clearTimeout(showUndo.timer);
  state.undo = undo;
  $("#undoText").textContent = message;
  $("#undoToast").classList.remove("hidden");
  showUndo.timer = setTimeout(hideUndo, UNDO_MS);
}

function hideUndo() {
  clearTimeout(showUndo.timer);
  state.undo = null;
  $("#undoToast").classList.add("hidden");
}

// Tooltip with a key hint for every [data-key] control.
function showTip(target) {
  const tip = $("#tip");
  tip.replaceChildren(document.createTextNode(target.getAttribute("aria-label") || target.textContent.trim()), document.createTextNode(" "), el("kbd", null, target.dataset.key));
  const rect = target.getBoundingClientRect();
  tip.style.left = `${Math.max(8, rect.left)}px`;
  tip.style.top = `${rect.bottom + 6}px`;
  tip.classList.remove("hidden");
}

function hideTip() {
  $("#tip").classList.add("hidden");
}

async function refreshSessions() {
  const list = $("#sessionList");
  const done = startLoading(list, "session", state.sessions.length > 0);
  setRefreshing("sessions", true);
  try {
    state.sessions = await req("/v1/sessions");
  } catch (err) {
    done();
    setRefreshing("sessions", false);
    if (state.sessions.length === 0) setEmptyState(list, err.message);
    else setStaleNote(list, err.message);
    if (state.sessions.length === 0) throw err;
    return;
  }
  done();
  setRefreshing("sessions", false);
  setStaleNote(list, "");
  renderSessionList();
}

function renderSessionList() {
  const list = $("#sessionList");
  list.replaceChildren();
  if (state.sessions.length === 0) {
    setEmptyState(list, "No sessions yet. Create one with New.");
    return;
  }
  for (const session of state.sessions) {
    const button = el("button", `session-item${state.current?.id === session.id ? " active" : ""}`);
    button.type = "button";
    button.append(el("span", "title", session.title || "Untitled"));
    button.append(el("span", "meta", `${session.status} · ${new Date(session.updatedAt).toLocaleTimeString()}`));
    if (isRunning(session.id)) button.append(el("span", "meta", "running"));
    button.onclick = () => openSession(session.id);
    // Prefetch the transcript after 80 ms of hover or focus.
    button.addEventListener("pointerenter", () => schedulePrefetch(session.id));
    button.addEventListener("pointerleave", cancelPrefetch);
    button.addEventListener("focus", () => schedulePrefetch(session.id));
    button.addEventListener("blur", cancelPrefetch);
    list.append(button);
  }
  const live = state.current && state.sessions.find((session) => session.id === state.current.id);
  if (live) {
    state.current.title = live.title;
    $("#sessionTitle").textContent = live.title || "Session";
  }
}

async function refreshSettings() {
  state.settings = await req("/v1/settings");
  state.order = (await req("/v1/models/order")).order || [];
  armOrderTimer();
  renderModelSelect();
  renderOrder();
  renderModelCards();
  $("#modeSelect").value = state.settings.mode;
}

function orderRoutes() {
  return state.order.map((row) => row.model);
}

let orderTimer = 0;

/** Ask the engine again when the first timed rest ends, so "resting until HH:MM" does not outstay its time. */
function armOrderTimer() {
  clearTimeout(orderTimer);
  const due = state.order.map((row) => Date.parse(row.until || "")).filter((at) => Number.isFinite(at) && at > Date.now());
  if (due.length > 0) orderTimer = setTimeout(() => void refreshOrder(), Math.min(...due) - Date.now() + 1000);
}

/** Why a model in the order cannot be asked right now, in a few words. Empty when it can. */
function restingText(row) {
  if (!row || !row.why) return "";
  const until = row.time ? ` until ${row.time}` : "";
  switch (row.why) {
    case "busy":
    case "used_up":
      return `resting${until}`;
    case "down":
      return `not reachable, waiting${until}`;
    case "key_refused":
      return "key refused";
    case "gone":
      return "no longer offered";
    default:
      return "check its key and plan";
  }
}

/** The top bar list: Automatic first, then its order (with who is resting), then the other models. */
function renderModelSelect() {
  const modelSelect = $("#modelSelect");
  const ordered = orderRoutes();
  const current = state.settings?.model || "";
  const others = [...new Set([current, ...state.models.map((model) => model.route)])]
    .filter((route) => route && route !== AUTO && !ordered.includes(route))
    .sort();
  const restingByRoute = new Map(state.order.filter((row) => row.why).map((row) => [row.model, restingText(row)]));
  const restingCount = restingByRoute.size;
  modelSelect.replaceChildren();
  for (const route of [AUTO, ...ordered, ...others]) {
    let label = route;
    if (route === AUTO) {
      if (ordered.length === 0) label = "Automatic (set up your order first)";
      else if (restingCount > 0) label = `Automatic (your order, ${restingCount} resting)`;
      else label = "Automatic (your order, carries on at a limit)";
    } else if (restingByRoute.has(route)) {
      label = `${route} — ${restingByRoute.get(route)}`;
    }
    const option = el("option", null, label);
    option.value = route;
    // An empty order has nothing to ask, so Automatic cannot be chosen. The engine refuses a run with the same words.
    if (route === AUTO && ordered.length === 0 && current !== AUTO) option.disabled = true;
    modelSelect.append(option);
  }
  modelSelect.value = current;
}

/** The order editor in Settings, Models: each model, who is resting, and the buttons to move, remove or wake. */
function renderOrder() {
  const list = $("#orderList");
  const active = document.activeElement;
  const focusedItem = active && active.dataset?.action && list.contains?.(active) ? active.closest?.(".order-item") : null;
  const focused = focusedItem ? { route: focusedItem.dataset.route || "", action: active.dataset.action, at: [...list.children].indexOf(focusedItem) } : null;
  list.replaceChildren();
  const rows = state.order;
  const last = rows.length - 1;
  const buttons = new Map();
  if (rows.length === 0) {
    list.append(el("p", "empty-state muted", "Nothing in it yet. Pick the model you like best first: choose Add to order on a model below."));
  }
  rows.forEach((row, at) => {
    const item = el("div", "order-item");
    item.dataset.route = row.model;
    const head = el("div", "order-item-head");
    head.append(el("span", "order-number muted", `${at + 1}.`), el("span", "order-route", row.model));
    item.append(head);
    const resting = restingText(row);
    if (resting) item.append(el("span", "order-resting", resting));
    const actions = el("div", "order-actions");
    const move = (by) => {
      const routes = orderRoutes();
      const to = Math.min(Math.max(at + by, 0), last);
      routes.splice(at, 1);
      routes.splice(to, 0, row.model);
      void saveOrder(routes).catch((err) => toast(err.message, true));
    };
    const up = el("button", "small ghost", "Up");
    up.type = "button";
    up.disabled = at === 0;
    up.dataset.action = "up";
    up.setAttribute("aria-label", `Move ${row.model} up`);
    up.onclick = () => move(-1);
    const down = el("button", "small ghost", "Down");
    down.type = "button";
    down.disabled = at === last;
    down.dataset.action = "down";
    down.setAttribute("aria-label", `Move ${row.model} down`);
    down.onclick = () => move(1);
    const remove = el("button", "small ghost", "Remove");
    remove.type = "button";
    remove.dataset.action = "remove";
    remove.setAttribute("aria-label", `Remove ${row.model} from your order`);
    remove.onclick = () => void saveOrder(orderRoutes().filter((route) => route !== row.model)).catch((err) => toast(err.message, true));
    actions.append(up, down, remove);
    item.append(actions);
    buttons.set(row.model, { up, down, remove });
    list.append(item);
  });
  // The buttons are redrawn after each move, so keyboard focus goes back to the same row's button.
  if (focused) {
    const fallback = rows[Math.min(Math.max(focused.at, 0), last)];
    const set = buttons.get(focused.route) || (fallback ? buttons.get(fallback.model) : undefined);
    const other = focused.action === "up" ? "down" : "up";
    [set?.[focused.action], set?.[other], set?.remove].find((button) => button && !button.disabled)?.focus?.();
  }
  const anyResting = rows.some((row) => row.why);
  $("#wakeOrder").classList.toggle("hidden", !anyResting);
  const hint = $("#orderHint");
  if (state.orderTrying) {
    hint.className = "order-hint muted";
    hint.textContent = `Asking ${state.orderTrying} to use a tool. This can take a minute.`;
  } else if (state.orderSaid) {
    hint.className = `order-hint ${state.orderSaid.ok ? "ok" : "bad"}`;
    hint.textContent = state.orderSaid.text;
  } else if (rows.length === 0) {
    hint.className = "order-hint muted";
    hint.textContent = "Automatic needs at least one model in its order.";
  } else {
    hint.className = "order-hint muted";
    hint.textContent = "";
  }
}

async function refreshOrder() {
  try {
    state.order = (await req("/v1/models/order")).order || [];
  } catch {
    return; // keep the list we have; the next event or the Models tab asks again
  }
  armOrderTimer();
  renderOrder();
  if (state.settings) renderModelSelect();
  renderModelCards();
}

async function saveOrder(routes) {
  const body = await req("/v1/models/order", { method: "PUT", body: JSON.stringify({ order: routes }) });
  state.order = body.order || [];
  armOrderTimer();
  state.orderSaid = null;
  renderOrder();
  if (state.settings) renderModelSelect();
  renderModelCards();
}

/** Automatic can be chosen only when the order has at least one model. */
async function selectModel(route) {
  if (route === AUTO && orderRoutes().length === 0) {
    toast("Set up your order first, in Settings, Models.", true);
    renderModelSelect();
    return;
  }
  try {
    await req("/v1/settings", { method: "PUT", body: JSON.stringify({ model: route }) });
    state.settings.model = route;
    toast(route === AUTO ? "model: Automatic" : `model: ${route}`);
  } catch (err) {
    toast(err.message, true);
  }
  renderModelSelect();
}

/** A model joins the order only after it answered and used a tool: the lists do not say which can. */
async function addToOrder(route) {
  if (state.orderTrying || orderRoutes().includes(route)) return;
  if (orderRoutes().length >= ORDER_MAX) {
    toast(`Your order is full (${ORDER_MAX} models). Remove one first.`, true);
    return;
  }
  state.orderTrying = route;
  state.orderSaid = null;
  renderOrder();
  renderModelCards();
  let said;
  try {
    const tried = await req("/v1/models/order/try", { method: "POST", body: JSON.stringify({ model: route }) });
    const detail = String(tried.detail || "").trim().replace(/\.$/, "");
    if (tried.ok) {
      const body = await req("/v1/models/order", { method: "PUT", body: JSON.stringify({ order: [...orderRoutes(), route] }) });
      state.order = body.order || [];
      armOrderTimer();
      said = { ok: true, text: `${detail}. It is in your order now.` };
    } else {
      said = { ok: false, text: `Not added. ${detail}.` };
    }
  } catch (err) {
    said = { ok: false, text: `Not added. ${err.message}.` };
  }
  state.orderTrying = "";
  state.orderSaid = said;
  renderOrder();
  if (state.settings) renderModelSelect();
  renderModelCards();
}

async function refreshModels() {
  const list = $("#modelsList");
  const done = startLoading(list, "model", state.models.length > 0);
  setRefreshing("models", true);
  try {
    state.models = await req("/v1/models");
  } catch (err) {
    done();
    setRefreshing("models", false);
    if (state.models.length === 0) {
      setEmptyState(list, err.message);
      throw err;
    }
    setStaleNote(list, err.message);
    return;
  }
  done();
  setRefreshing("models", false);
  setStaleNote(list, "");
  renderProviderColumn();
  renderModelCards();
}

// Model picker: providers on the left, the chosen provider's models on the right.
function modelsForPicker() {
  return state.models.filter((model) => (model.providerId || "other") === state.pickerProvider);
}

function renderProviderColumn() {
  const column = $("#providerColumn");
  column.replaceChildren();
  const counts = new Map();
  for (const model of state.models) {
    const id = model.providerId || "other";
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  if (counts.size === 0) return;
  if (!counts.has(state.pickerProvider)) state.pickerProvider = [...counts.keys()][0];
  for (const [id, count] of counts) {
    const provider = state.providers.find((item) => item.id === id);
    const label = provider?.name || provider?.kind || id;
    const button = el("button", "provider-pick");
    button.type = "button";
    button.dataset.provider = id;
    button.setAttribute("aria-pressed", id === state.pickerProvider ? "true" : "false");
    button.append(el("span", null, label), el("span", "muted tabular", ` ${count}`));
    button.addEventListener("pointerenter", (event) => pickerHover(id, event));
    button.addEventListener("focus", () => selectPickerProvider(id));
    button.onclick = () => selectPickerProvider(id);
    column.append(button);
  }
}

function selectPickerProvider(id) {
  if (state.pickerProvider === id && state.picker.pending === null) return;
  state.picker.pending = null;
  state.pickerProvider = id;
  for (const button of document.querySelectorAll(".provider-pick")) {
    button.setAttribute("aria-pressed", button.dataset.provider === id ? "true" : "false");
  }
  renderModelCards();
}

// Safe triangle: while the pointer moves from the provider list toward the model list,
// the row does not change. The change waits until the pointer leaves the triangle.
function inSafeTriangle(p, prev, rect) {
  const a = prev;
  const b = { x: rect.left, y: rect.top };
  const c = { x: rect.left, y: rect.bottom };
  const sign = (p1, p2, p3) => (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
  const d1 = sign(p, a, b);
  const d2 = sign(p, b, c);
  const d3 = sign(p, c, a);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function pickerHover(id, event) {
  const rect = $("#modelsList").getBoundingClientRect();
  const prev = state.picker.last;
  const now = { x: event.clientX, y: event.clientY };
  if (prev && inSafeTriangle(now, prev, rect)) {
    state.picker.pending = id;
    return;
  }
  selectPickerProvider(id);
}

function renderModelCards() {
  const list = $("#modelsList");
  list.replaceChildren();
  if (state.models.length === 0) list.append(el("p", "empty-state muted", "No models yet. Add a provider, then sync."));
  for (const model of modelsForPicker()) {
    const card = el("div", "card");
    const head = el("div", "head");
    head.append(el("span", "mono", model.route));
    const badges = el("span", "row");
    if (model.free) badges.append(el("span", "badge free", "free"));
    if (model.classification === "local") badges.append(el("span", "badge local", "local"));
    if (model.classification === "unclassified") badges.append(el("span", "badge warn", "unclassified"));
    const step = state.order.find((row) => row.model === model.route);
    if (step) {
      const resting = restingText(step);
      badges.append(el("span", resting ? "badge warn" : "badge", resting || "in your order"));
    }
    head.append(badges);
    card.append(head);
    card.append(
      el(
        "div",
        "mono",
        `in ${model.priceIn ?? "?"} / out ${model.priceOut ?? "?"} per token · verified ${model.verifiedAt ? new Date(model.verifiedAt).toLocaleString() : "never"}`,
      ),
    );
    const actions = el("div", "actions");
    const inOrder = Boolean(step);
    const trying = state.orderTrying === model.route;
    const add = el("button", "small", trying ? "Trying it…" : inOrder ? "In your order" : "Add to order");
    add.type = "button";
    add.dataset.action = "add";
    add.disabled = inOrder || Boolean(state.orderTrying) || orderRoutes().length >= ORDER_MAX;
    add.setAttribute(
      "aria-label",
      trying ? `Testing ${model.route} with a tool call` : inOrder ? `${model.route} is in your order` : `Test ${model.route} with a tool call and add it to your order`,
    );
    if (!inOrder && !trying && orderRoutes().length >= ORDER_MAX) add.title = `Your order is full (${ORDER_MAX} models). Remove one first.`;
    add.onclick = () => void addToOrder(model.route);
    actions.append(add);
    card.append(actions);
    list.append(card);
  }
  $("#modelHint").textContent = `${state.models.length} route(s)`;
}

const FEATURED_PROVIDER_CARDS = [
  { kind: "openrouter", name: "OpenRouter", docsUrl: "https://openrouter.ai/keys", keyHint: "sk-or-…", needsKey: true, experimental: false },
  { kind: "nvidia", name: "NVIDIA NIM", docsUrl: "https://build.nvidia.com/settings/api-keys", keyHint: "nvapi-…", needsKey: true, experimental: false },
  { kind: "experiential", name: "Experiential Labs", docsUrl: "https://docs.experientiallabs.ai/docs/quickstart", keyHint: "xpl_…", needsKey: true, experimental: true },
  { kind: "opencode-go", name: "OpenCode Go", docsUrl: "https://opencode.ai/docs/console/go", keyHint: "OpenCode key", needsKey: true, experimental: false },
  { kind: "ollama", name: "Ollama", docsUrl: "https://ollama.com", keyHint: "", needsKey: false, experimental: false },
];

function storedProvider(providers, kind) {
  return (providers || []).find((provider) => provider.kind === kind);
}

function mergeProviderEntry(base, catalogRow, stored) {
  const row = catalogRow || {};
  const fromStore = stored || {};
  const id = row.id || fromStore.id || null;
  return {
    kind: base.kind,
    name: row.name || base.name || fromStore.name || base.kind,
    docsUrl: row.docsUrl ?? base.docsUrl ?? "",
    keyHint: row.keyHint ?? base.keyHint ?? "",
    needsKey: row.needsKey ?? base.needsKey ?? base.kind !== "ollama",
    experimental: base.kind === "experiential" || Boolean(row.experimental ?? base.experimental),
    configured: Boolean(row.configured || fromStore.id),
    hasKey: Boolean(row.hasKey || fromStore.hasKey),
    id,
    baseUrl: row.baseUrl || fromStore.baseUrl || "",
    modelCount:
      typeof row.modelCount === "number"
        ? row.modelCount
        : (state.models || []).filter((model) => model.providerId === id).length,
  };
}

function buildProviderCards(catalog, providers) {
  const catalogRows = Array.isArray(catalog) ? catalog : [];
  const byKind = new Map(catalogRows.map((row) => [row.kind, row]));
  const cards = FEATURED_PROVIDER_CARDS.map((base) =>
    mergeProviderEntry(base, byKind.get(base.kind), storedProvider(providers, base.kind)),
  );
  const seen = new Set(FEATURED_PROVIDER_CARDS.map((base) => base.kind));
  for (const row of catalogRows) {
    if (seen.has(row.kind)) continue;
    seen.add(row.kind);
    cards.push(
      mergeProviderEntry(
        {
          kind: row.kind,
          name: row.name || row.kind,
          docsUrl: row.docsUrl || "",
          keyHint: row.keyHint || "",
          needsKey: row.needsKey !== false && row.kind !== "ollama",
          experimental: Boolean(row.experimental),
        },
        row,
        storedProvider(providers, row.kind),
      ),
    );
  }
  for (const stored of providers || []) {
    if (seen.has(stored.kind)) continue;
    seen.add(stored.kind);
    cards.push(
      mergeProviderEntry(
        {
          kind: stored.kind,
          name: stored.name || stored.kind,
          docsUrl: "",
          keyHint: "",
          needsKey: stored.kind !== "ollama" && stored.kind !== "echo",
          experimental: false,
        },
        null,
        stored,
      ),
    );
  }
  return cards;
}

function providerStatusText(entry) {
  const note = state.providerNotes[entry.kind];
  if (note?.text) return note.text;
  if (!entry.configured && !entry.hasKey) return "Not configured";
  if (entry.hasKey && !entry.configured) return "Key in environment · not synced";
  if (entry.hasKey) return `Key saved · ${entry.modelCount ?? 0} models`;
  return `Connected · ${entry.modelCount ?? 0} models`;
}

async function afterProviderChange() {
  await refreshProviders();
  await refreshModels();
  await refreshSettings();
}

async function saveProviderKey(entry, input, saveBtn, status) {
  const apiKey = input.value.trim();
  if (!apiKey) return;
  // A kind without a fixed address: the person says where the key goes.
  const named = !entry.docsUrl && entry.baseUrl ? entry.baseUrl : "";
  if (named && !window.confirm(`Send this key to ${named}?`)) return;
  input.value = "";
  saveBtn.dataset.busy = "1";
  saveBtn.disabled = true;
  try {
    const result = await req(`/v1/providers/${encodeURIComponent(entry.kind)}/key`, {
      method: "PUT",
      body: JSON.stringify({ apiKey, ...(named ? { baseUrl: named } : {}) }),
    });
    if (result.syncError) toast(result.syncError, true);
    else if (result.test?.ok === false) toast(result.test.detail || "key test failed", true);
    else toast("Key saved");
    if (result.syncError) {
      state.providerNotes[entry.kind] = { text: result.syncError, err: true };
    } else if (result.test?.ok === false && result.test.detail) {
      state.providerNotes[entry.kind] = { text: result.test.detail, err: true };
    } else {
      const count = result.test?.modelCount ?? result.synced ?? 0;
      state.providerNotes[entry.kind] = { text: `Key saved · ${count} models`, err: false };
    }
    await afterProviderChange();
  } catch (err) {
    toast(err.message, true);
    state.providerNotes[entry.kind] = { text: err.message, err: true };
    status.textContent = err.message;
    status.className = "provider-status err";
  } finally {
    saveBtn.dataset.busy = "0";
    saveBtn.disabled = !input.value.trim();
  }
}

async function checkProviderModels(entry) {
  try {
    if (!entry.id) {
      if (!entry.hasKey) {
        toast(entry.needsKey ? "Save a key first" : "Connect first", true);
        return;
      }
      const created = await req("/v1/providers", {
        method: "POST",
        body: JSON.stringify({ kind: entry.kind, baseUrl: entry.baseUrl || undefined }),
      });
      entry.id = created.id || created.provider?.id;
      if (typeof created.synced === "number") {
        toast(created.syncError || `${created.synced} models`);
        if (created.syncError) state.providerNotes[entry.kind] = { text: created.syncError, err: true };
        else state.providerNotes[entry.kind] = { text: `Key saved · ${created.synced} models`, err: false };
        await afterProviderChange();
        return;
      }
    }
    if (!entry.id) {
      toast("Save a key first", true);
      return;
    }
    const result = await req("/v1/models/sync", {
      method: "POST",
      body: JSON.stringify({ providerId: entry.id }),
    });
    if (result.error) toast(result.error, true);
    else toast(typeof result.synced === "number" ? `${result.synced} models` : "models synced");
    await afterProviderChange();
  } catch (err) {
    toast(err.message, true);
  }
}

async function removeConfiguredProvider(entry) {
  if (!entry.id) return;
  if (!confirm(`Remove ${entry.name || entry.kind}?`)) return;
  try {
    await req(`/v1/providers/${encodeURIComponent(entry.id)}`, { method: "DELETE" });
    await afterProviderChange();
  } catch (err) {
    toast(err.message, true);
  }
}

async function connectOllama(btn) {
  btn.disabled = true;
  try {
    const result = await req("/v1/providers", { method: "POST", body: JSON.stringify({ kind: "ollama" }) });
    if (result.syncError) toast(result.syncError, true);
    else toast("Connected");
    await afterProviderChange();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

function renderProviderCard(entry) {
  const card = el("div", "provider-card");
  card.dataset.kind = entry.kind;

  const head = el("div", "head");
  const titles = el("div", "row");
  titles.append(el("span", "provider-title", entry.name));
  if (entry.experimental) titles.append(el("span", "badge experimental", "experimental"));
  head.append(titles);
  if (entry.docsUrl) {
    const link = el("a", "docs-link", "Get a key");
    link.href = entry.docsUrl;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    head.append(link);
  }
  card.append(head);

  const status = el("div", "provider-status", providerStatusText(entry));
  const note = state.providerNotes[entry.kind];
  if (note?.err) status.classList.add("err");
  else if (entry.hasKey || entry.configured) status.classList.add("ok");
  card.append(status);

  if (!entry.needsKey) {
    const actions = el("div", "row");
    if (entry.kind === "ollama" && !entry.configured) {
      const connect = el("button", "small primary", "Connect");
      connect.type = "button";
      connect.onclick = () => void connectOllama(connect);
      actions.append(connect);
    } else if (entry.configured) {
      const check = el("button", "small ghost", "Check models");
      check.type = "button";
      check.onclick = () => void checkProviderModels(entry);
      actions.append(check);
    }
    if (entry.configured && entry.id) {
      const remove = el("button", "small ghost", "Remove");
      remove.type = "button";
      remove.onclick = () => void removeConfiguredProvider(entry);
      actions.append(remove);
    }
    if (actions.childNodes.length) card.append(actions);
    return card;
  }

  const keyRow = el("div", "key-row");
  const input = el("input");
  input.type = "password";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.placeholder = entry.keyHint || "API key";
  input.setAttribute("aria-label", `${entry.name} API key`);
  const save = el("button", "small", "Save key");
  save.type = "button";
  save.disabled = true;
  input.addEventListener("input", () => {
    save.disabled = !input.value.trim() || save.dataset.busy === "1";
  });
  save.onclick = () => void saveProviderKey(entry, input, save, status);
  keyRow.append(input);
  keyRow.append(save);
  card.append(keyRow);

  const actions = el("div", "row");
  if (entry.hasKey) {
    const check = el("button", "small ghost", "Check models");
    check.type = "button";
    check.onclick = () => void checkProviderModels(entry);
    actions.append(check);
  }
  if (entry.configured && entry.id) {
    const remove = el("button", "small ghost", "Remove");
    remove.type = "button";
    remove.onclick = () => void removeConfiguredProvider(entry);
    actions.append(remove);
  }
  if (actions.childNodes.length) card.append(actions);
  return card;
}

async function refreshKeysFolder() {
  const pathNode = $("#keysFilePath");
  if (!pathNode) return;
  try {
    const info = await req("/v1/keys");
    pathNode.textContent = info.file || info.folder || "Keys folder unavailable.";
  } catch (err) {
    pathNode.textContent = err.message;
  }
}

async function openKeysFolder() {
  const info = await req("/v1/keys/open", { method: "POST", body: JSON.stringify({}) });
  toast(info.folder ? `Opened ${info.folder}` : "Opened keys folder");
}

async function reloadKeys() {
  const result = await req("/v1/keys/reload", { method: "POST", body: JSON.stringify({}) });
  const count = Array.isArray(result.results) ? result.results.length : 0;
  toast(count ? `Reloaded ${count} key(s)` : "No keys in the file yet");
  await afterProviderChange();
  await refreshKeysFolder();
}

async function refreshFiles() {
  const list = $("#fileList");
  if (!list) return;
  if (!state.projectRoot) {
    setEmptyState(list, "Open a folder to browse files.");
    return;
  }
  try {
    const query = new URLSearchParams({ root: state.projectRoot, path: state.filePath || "" });
    const done = startLoading(list, "file", list.querySelectorAll(".file-item").length > 0);
    let data;
    try {
      data = await req(`/v1/files?${query}`);
    } finally {
      done();
    }
    list.replaceChildren();
    if (!data.entries?.length) {
      setEmptyState(list, "This folder is empty.");
      return;
    }
    for (const entry of data.entries) {
      const button = el("button", `file-item ${entry.type}`, entry.type === "dir" ? `${entry.name}/` : entry.name);
      button.type = "button";
      button.onclick = () => {
        if (entry.type === "dir") {
          state.filePath = entry.path;
          void refreshFiles().catch((err) => toast(err.message, true));
        } else {
          void previewFile(entry.path).catch((err) => toast(err.message, true));
        }
      };
      list.append(button);
    }
  } catch (err) {
    setEmptyState(list, err.message);
  }
}

async function previewFile(relative) {
  const query = new URLSearchParams({ root: state.projectRoot, path: relative });
  const data = await req(`/v1/file?${query}`);
  const pane = $("#codePane");
  setEditorMode("file");
  pane.classList.remove("is-empty");
  pane.classList.remove("is-fail");
  pane.textContent = data.truncated ? `${data.text}\n…` : data.text;
  $("#codePaneTitle").textContent = data.path;
  rememberTab(data.path);
}

// Line diff: LCS over whole lines. Above the size limit the panes show a plain note.
function lineOps(a, b) {
  const m = a.length;
  const n = b.length;
  if (m * n > DIFF_CELL_LIMIT) return null;
  const w = n + 1;
  const dp = new Uint32Array((m + 1) * w);
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push(["eq", a[i]]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      ops.push(["del", a[i]]);
      i += 1;
    } else {
      ops.push(["add", b[j]]);
      j += 1;
    }
  }
  while (i < m) ops.push(["del", a[i++]]);
  while (j < n) ops.push(["add", b[j++]]);
  return ops;
}

// Changed lines between two unchanged lines are paired side by side.
function diffRows(ops) {
  const rows = [];
  let dels = [];
  let adds = [];
  const flush = () => {
    const count = Math.max(dels.length, adds.length);
    for (let t = 0; t < count; t += 1) {
      rows.push({ l: t < dels.length ? dels[t] : null, r: t < adds.length ? adds[t] : null, same: false });
    }
    dels = [];
    adds = [];
  };
  for (const [type, text] of ops) {
    if (type === "eq") {
      flush();
      rows.push({ l: text, r: text, same: true });
    } else if (type === "del") {
      dels.push(text);
    } else {
      adds.push(text);
    }
  }
  flush();
  return rows;
}

function renderDiffLines(before, after) {
  const beforePane = $("#diffBefore");
  const afterPane = $("#diffAfter");
  beforePane.replaceChildren();
  afterPane.replaceChildren();
  const ops = lineOps(String(before ?? "").split("\n"), String(after ?? "").split("\n"));
  if (!ops) {
    beforePane.textContent = DIFF_TOO_BIG;
    afterPane.textContent = DIFF_TOO_BIG;
    return;
  }
  for (const row of diffRows(ops)) {
    const leftClass = row.same ? "" : row.l === null ? " empty" : " del";
    const rightClass = row.same ? "" : row.r === null ? " empty" : " add";
    beforePane.append(el("span", `diff-line${leftClass}`, row.l ?? ""), "\n");
    afterPane.append(el("span", `diff-line${rightClass}`, row.r ?? ""), "\n");
  }
}

function showChange(change) {
  state.activeChange = change.path;
  setEditorMode("diff");
  rememberTab(change.path);
  if (change.binary) {
    $("#diffBefore").textContent = "Binary file. Text diff is not shown.";
    $("#diffAfter").textContent = "Binary file. Text diff is not shown.";
    return;
  }
  const before = change.existedBefore ? change.before ?? "" : "";
  const after = change.existsAfter ? change.after ?? "" : "";
  renderDiffLines(before, after);
  if (change.truncated) {
    $("#diffAfter").append(el("span", "muted", "\nDiff truncated."));
  }
}

async function refreshChanges() {
  const list = $("#changeList");
  if (!state.current) {
    setEmptyState(list, "Open a session to see AI file changes.");
    return;
  }
  try {
    const data = await req(`/v1/sessions/${state.current.id}/changes`);
    state.changes = data.files || [];
  } catch (err) {
    setEmptyState(list, err.message);
    throw err;
  }
  list.replaceChildren();
  if (state.changes.length === 0) {
    setEmptyState(list, "No AI file changes in this session yet.");
    return;
  }
  for (const change of state.changes) {
    const button = el("button", "file-item file", change.path);
    button.type = "button";
    button.onclick = () => showChange(change);
    list.append(button);
  }
}

async function openWorkspace(rootPath) {
  const root = (rootPath || "").trim();
  if (!root) {
    toast("Enter a folder path", true);
    return;
  }
  const project = await req("/v1/workspace", { method: "POST", body: JSON.stringify({ rootPath: root }) });
  setProjectRoot(project.rootPath || root);
  state.projectId = project.id || "";
  state.filePath = "";
  await refreshFiles();
  const session = await req("/v1/sessions", {
    method: "POST",
    body: JSON.stringify({ projectRoot: state.projectRoot }),
  });
  await refreshSessions();
  await openSession(session.id);
  showRail("files");
}

async function browseWorkspace() {
  const picked = await req("/v1/workspace/pick", { method: "POST", body: JSON.stringify({}) });
  if (!picked.path) return;
  $("#projectPath").value = picked.path;
  await openWorkspace(picked.path);
}

function mentionQuery(text) {
  const match = /(^|\s)@([^\s]*)$/.exec(text);
  return match ? match[2] : null;
}

async function showMentionPalette(partial) {
  const list = $("#mentionList");
  if (!state.projectRoot) {
    $("#mentionPalette").classList.add("hidden");
    state.mentionOpen = false;
    return;
  }
  const query = new URLSearchParams({ root: state.projectRoot, q: partial || "" });
  const data = await req(`/v1/mentions?${query}`);
  list.replaceChildren();
  const files = data.files || [];
  for (const file of files) {
    const item = el("button", "command-item");
    item.type = "button";
    item.append(el("div", "command-name", file));
    item.onclick = () => insertMention(file);
    list.append(item);
  }
  state.mentionOpen = files.length > 0;
  $("#mentionPalette").classList.toggle("hidden", !state.mentionOpen);
}

function insertMention(file) {
  const input = $("#input");
  input.value = input.value.replace(/(^|\s)@([^\s]*)$/, `$1@${file} `);
  state.mentionOpen = false;
  $("#mentionPalette").classList.add("hidden");
  input.focus();
}

async function refreshProviders() {
  const list = $("#providersList");
  setEmptyState(list, "Loading providers.");
  await refreshKeysFolder();
  let catalog = null;
  try {
    const data = await req("/v1/providers/catalog");
    catalog = Array.isArray(data) ? data : null;
  } catch {
    catalog = null;
  }
  try {
    state.providers = await req("/v1/providers");
  } catch {
    if (!Array.isArray(state.providers)) state.providers = [];
  }
  list.replaceChildren();
  const cards = buildProviderCards(catalog, state.providers);
  if (cards.length === 0) {
    setEmptyState(list, "No providers yet.");
    return;
  }
  for (const entry of cards) {
    list.append(renderProviderCard(entry));
  }
}

// Approvals: the card above the composer shows the first pending request.
/** Everything the tool will act on. The engine only fills fields the tool really takes. */
function approvalTarget(request) {
  const target = [request.command, request.path, request.url, request.query].filter(Boolean).join("\n") || "This tool named no command, path or address.";
  return request.change ? `${target}\n\n${request.change}` : target;
}

function renderApprovalCard() {
  const card = $("#approvalCard");
  const banner = $("#approvalBanner");
  const first = state.approvals[0];
  if (!first) {
    card.classList.add("hidden");
    card.dataset.id = "";
    banner.classList.add("hidden");
    return;
  }
  const request = first.request || {};
  const tool = request.tool || request.name || "tool";
  $("#approvalTool").textContent = tool;
  $("#approvalTarget").textContent = approvalTarget(request);
  $("#approvalReason").textContent = request.reason || "No reason given.";
  $("#approvalCount").textContent = state.approvals.length > 1 ? `1 of ${state.approvals.length}` : "";
  if (card.dataset.id !== String(first.id)) {
    card.dataset.id = first.id;
    state.approvalShownAt = performance.now();
    $("#approvalTarget").scrollTop = 0;
    if (card.contains(document.activeElement)) card.focus(); // off the Allow button
  }
  card.classList.remove("hidden");
  banner.textContent = `Approval waiting: ${tool}. Open to allow or deny.`;
  banner.classList.remove("hidden");
}

async function decideApproval(id, approved) {
  if (!id || state.deciding) return;
  // The key or click may have been meant for the request that was here a moment ago.
  if (approved && performance.now() - state.approvalShownAt < 600) {
    state.approvalShownAt = performance.now(); // so a key held down never gets there
    toast("A new request just appeared. Read it, then allow it.");
    return;
  }
  state.deciding = true;
  const buttons = [$("#approvalAllow"), $("#approvalDeny")];
  buttons.forEach((button) => (button.disabled = true));
  try {
    await req(`/v1/approvals/${encodeURIComponent(id)}/decide`, { method: "POST", body: JSON.stringify({ approved }) });
    await refreshApprovals();
  } catch (err) {
    toast(err.message, true);
    if (/no longer waiting/.test(err.message)) void refreshApprovals().catch(() => {}); // answered elsewhere or timed out
  } finally {
    state.deciding = false;
    buttons.forEach((button) => (button.disabled = false));
  }
}

async function refreshApprovals() {
  const list = $("#approvalsList");
  try {
    state.approvals = await req("/v1/approvals?status=pending");
  } catch (err) {
    setEmptyState(list, err.message);
    renderApprovalCard();
    throw err;
  }
  list.replaceChildren();
  renderApprovalCard();
  if (state.approvals.length === 0) {
    list.append(el("p", "empty-state muted", "No pending approvals."));
    return;
  }
  for (const approval of state.approvals) {
    const card = el("div", "card");
    const request = approval.request || {};
    const tool = request.tool || request.name || "tool";
    const target = approvalTarget(request);
    card.append(el("div", null, tool), el("pre", "approval-target", target));
    card.append(el("div", "mono", request.reason || "approval required"));
    const actions = el("div", "approval-actions");
    for (const [label, approved] of [["Allow", true], ["Deny", false]]) {
      const button = el("button", "small", label);
      button.type = "button";
      button.onclick = () => void decideApproval(approval.id, approved);
      actions.append(button);
    }
    card.append(actions);
    list.append(card);
  }
}

function renderUsageCards(summary) {
  const cards = $("#usageCards");
  cards.replaceChildren();
  const periods = [
    ["Today", summary.today],
    ["This week", summary.week],
    ["This month", summary.month],
    ["All time", summary.all],
  ];
  for (const [label, period] of periods) {
    const card = el("div", "usage-card");
    card.append(el("h3", null, label));
    card.append(el("div", "tokens", `${formatTokens(period.tokens)} tokens`));
    card.append(el("div", "cost", `${period.requests} requests · ${formatCost(period.costUsd)}`));
    cards.append(card);
  }
  $("#tokenToday").textContent = periodLine(summary.today);
  $("#tokenWeek").textContent = periodLine(summary.week);
  $("#tokenMonth").textContent = periodLine(summary.month);
}

async function refreshUsage() {
  const list = $("#usageList");
  try {
    state.usageSummary = await req("/v1/usage/summary");
    state.usage = state.usageSummary.recent || [];
  } catch (err) {
    $("#usageSummary").textContent = err.message;
    $("#tokenToday").textContent = err.message;
    $("#tokenWeek").textContent = err.message;
    $("#tokenMonth").textContent = err.message;
    setEmptyState($("#usageCards"), err.message);
    setEmptyState(list, err.message);
    throw err;
  }
  renderUsageCards(state.usageSummary);
  list.replaceChildren();
  const all = state.usageSummary.all;
  $("#usageSummary").textContent = `${all.requests} requests · ${formatTokens(all.tokens)} tokens · ${formatCost(all.costUsd)}`;
  if (state.usage.length === 0) {
    list.append(el("p", "empty-state muted", "No usage recorded yet."));
    return;
  }
  const table = el("table", "usage-table");
  const head = el("tr");
  for (const label of ["time", "model", "in", "out", "cost"]) head.append(el("th", null, label));
  table.append(head);
  for (const row of state.usage.slice(0, 100)) {
    const tr = el("tr");
    tr.append(el("td", null, new Date(row.ts).toLocaleTimeString()));
    tr.append(el("td", null, `${row.provider}/${row.model}`));
    tr.append(el("td", null, String(row.input_tokens ?? 0)));
    tr.append(el("td", null, String(row.output_tokens ?? 0)));
    tr.append(el("td", null, `$${Number(row.cost_usd ?? 0).toFixed(5)}`));
    table.append(tr);
  }
  list.append(table);
}

// Missions of the open session.
function missionBadgeClass(status) {
  if (status === "running" || status === "waiting") return "running";
  if (status === "done") return "done";
  if (status === "stuck" || status === "failed" || status === "exhausted") return "bad";
  return "";
}

function upsertMission(mission) {
  if (!mission || !state.current || mission.sessionId !== state.current.id) return;
  const index = state.missions.findIndex((item) => item.id === mission.id);
  if (index === -1) state.missions.unshift(mission);
  else state.missions[index] = mission;
  renderMissions();
}

async function refreshMissions() {
  const list = $("#missionsList");
  if (!state.current) {
    state.missions = [];
    state.missionsError = "";
    setEmptyState(list, "Open a session to see its missions.");
    return;
  }
  const sessionId = state.current.id;
  const done = startLoading(list, "mission", state.missions.length > 0);
  try {
    const data = await req(`/v1/missions?sessionId=${encodeURIComponent(sessionId)}`);
    if (state.current?.id !== sessionId) return;
    state.missions = Array.isArray(data) ? data : [];
    state.missionsError = "";
  } catch (err) {
    if (state.current?.id !== sessionId) return;
    state.missionsError = err.message;
  } finally {
    done();
  }
  renderMissions();
}

function renderMissions() {
  const list = $("#missionsList");
  list.replaceChildren();
  if (!state.current) {
    setEmptyState(list, "Open a session to see its missions.");
    return;
  }
  if (state.missionsError) {
    list.append(errorBlock(state.missionsError, refreshMissions));
    return;
  }
  if (state.missions.length === 0) {
    setEmptyState(list, "No missions in this session yet.");
    return;
  }
  for (const mission of state.missions) {
    const card = el("div", "card");
    const head = el("div", "head");
    head.append(el("span", `badge ${missionBadgeClass(mission.status)}`, MISSION_LABELS[mission.status] || mission.status));
    head.append(el("span", "muted", `round ${mission.round} of ${mission.maxRounds}`));
    card.append(head);
    card.append(el("div", "mission-goal", mission.goal || ""));
    const bar = el("div", "progress");
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-label", "Rounds used");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(mission.maxRounds));
    bar.setAttribute("aria-valuenow", String(mission.round));
    const fill = el("span");
    fill.style.width = `${Math.min(100, (mission.round / Math.max(1, mission.maxRounds)) * 100)}%`;
    bar.append(fill);
    card.append(bar);
    if (mission.reason) card.append(el("div", "mission-reason", mission.reason));
    const actions = el("div", "actions");
    if (MISSION_STOPPABLE.has(mission.status)) {
      const stop = el("button", "small ghost", "Stop");
      stop.type = "button";
      stop.onclick = () => void missionAction(mission.id, "stop");
      actions.append(stop);
    }
    if (MISSION_RESUMABLE.has(mission.status)) {
      const resume = el("button", "small", "Resume");
      resume.type = "button";
      resume.onclick = () => void missionAction(mission.id, "resume");
      actions.append(resume);
    }
    if (actions.childNodes.length) card.append(actions);
    list.append(card);
  }
}

async function startMission(event) {
  event.preventDefault();
  if (!state.current) {
    toast("Open a session first", true);
    return;
  }
  const goal = $("#missionGoal").value.trim();
  if (!goal) {
    toast("Write a goal first", true);
    return;
  }
  const check = $("#missionCheck").value.trim();
  const maxRounds = Number($("#missionRounds").value);
  const body = {
    sessionId: state.current.id,
    goal,
    check: check || undefined,
    maxRounds: Number.isFinite(maxRounds) ? maxRounds : undefined,
    skills: state.pinned.slice(),
  };
  // A retry of the same unsent form reuses its key; a success or a change of the form gets a new one.
  const fingerprint = JSON.stringify(body);
  const reuse = state.missionAttempt && state.missionAttempt.fingerprint === fingerprint;
  const key = reuse ? state.missionAttempt.key : newKey();
  state.missionAttempt = { fingerprint, key };
  try {
    const mission = await req("/v1/missions", {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify(body),
    });
    state.missionAttempt = null;
    $("#missionGoal").value = "";
    $("#missionCheck").value = "";
    upsertMission(mission);
    toast("Mission started");
  } catch (err) {
    if (!err.network) state.missionAttempt = null;
    toast(err.message, true);
  }
}

async function missionAction(id, action) {
  try {
    const updated = await req(`/v1/missions/${encodeURIComponent(id)}/${action}`, { method: "POST", body: JSON.stringify({}) });
    if (updated && updated.id) upsertMission(updated);
    else await refreshMissions();
  } catch (err) {
    toast(err.message, true);
  }
}

// Skills: search, pin up to four. Pinned ids go with every message.
async function refreshSkills() {
  const list = $("#skillsList");
  const hadData = state.skills.length > 0;
  const done = startLoading(list, "skill", hadData);
  setRefreshing("skills", true);
  state.skillsError = "";
  state.skillsStale = "";
  const query = state.projectRoot ? `?root=${encodeURIComponent(state.projectRoot)}` : "";
  try {
    state.skills = await req(`/v1/skills${query}`);
  } catch (err) {
    // With saved skills on screen, a failed refresh keeps them and says so.
    if (hadData) state.skillsStale = err.message;
    else state.skillsError = err.message;
  } finally {
    done();
    setRefreshing("skills", false);
  }
  renderSkills();
}

function skillName(id) {
  return state.skills.find((skill) => skill.id === id)?.name || id;
}

function savePinnedSkills() {
  localStorage.setItem("infaix_pinned_skills", JSON.stringify(state.pinned));
}

function togglePinnedSkill(id) {
  if (state.pinned.includes(id)) {
    state.pinned = state.pinned.filter((item) => item !== id);
    savePinnedSkills();
    renderSkills();
    showUndo(`Unpinned ${skillName(id)}.`, () => {
      if (state.pinned.includes(id) || state.pinned.length >= PIN_LIMIT) {
        toast(`Could not restore. Up to ${PIN_LIMIT} can be pinned.`, true);
        return;
      }
      state.pinned = [...state.pinned, id];
      savePinnedSkills();
      renderSkills();
    });
    return;
  } else if (state.pinned.length >= PIN_LIMIT) {
    toast(`Unpin a skill first. Up to ${PIN_LIMIT} can be pinned.`, true);
    return;
  } else {
    state.pinned = [...state.pinned, id];
  }
  savePinnedSkills();
  renderSkills();
}

function renderSkills() {
  const pinnedBox = $("#pinnedSkills");
  const list = $("#skillsList");
  pinnedBox.replaceChildren();
  for (const id of state.pinned) {
    const chip = el("button", "pin-chip", `${skillName(id)} ×`);
    chip.type = "button";
    chip.setAttribute("aria-label", `Unpin ${skillName(id)}`);
    chip.onclick = () => togglePinnedSkill(id);
    pinnedBox.append(chip);
  }
  list.replaceChildren();
  if (state.skillsStale) setStaleNote(list, state.skillsStale);
  if (state.skillsError) {
    list.append(errorBlock(state.skillsError, refreshSkills));
    return;
  }
  if (state.skills.length === 0) {
    setEmptyState(list, "No skills found. Add one under the skills folder in your Infaix home.");
    return;
  }
  const query = ($("#skillSearch")?.value || "").trim().toLowerCase();
  const matches = state.skills.filter(
    (skill) =>
      (state.skillSource === "all" || skill.source === state.skillSource) &&
      (!query || [skill.name, skill.description, skill.id].some((text) => String(text || "").toLowerCase().includes(query))),
  );
  if (matches.length === 0) {
    setEmptyState(list, "No skill matches that search.");
    return;
  }
  const full = state.pinned.length >= PIN_LIMIT;
  list.append(el("p", "muted", `${state.pinned.length} of ${PIN_LIMIT} pinned`));
  // Rows are capped and paged so a large catalogue stays fast to render.
  const shown = matches.slice(0, state.skillLimit);
  for (const skill of shown) {
    const card = el("div", "card");
    const head = el("div", "head");
    head.append(el("strong", null, skill.name || skill.id));
    head.append(el("span", "skill-source", SKILL_SOURCES[skill.source] || skill.source || ""));
    card.append(head);
    if (skill.description) card.append(el("div", "skill-desc", skill.description));
    const pinned = state.pinned.includes(skill.id);
    const pin = el("button", "small", pinned ? "Unpin" : "Pin");
    pin.type = "button";
    pin.setAttribute("aria-pressed", pinned ? "true" : "false");
    pin.setAttribute("aria-label", `${pinned ? "Unpin" : "Pin"} ${skill.name || skill.id}`);
    pin.disabled = !pinned && full;
    if (!pinned && full) pin.title = `Unpin a skill first. Up to ${PIN_LIMIT} can be pinned.`;
    pin.onclick = () => togglePinnedSkill(skill.id);
    const actions = el("div", "actions");
    actions.append(pin);
    card.append(actions);
    list.append(card);
  }
  $("#skillsCount").textContent = `Showing ${shown.length} of ${matches.length} skills`;
  $("#skillsMore").classList.toggle("hidden", shown.length >= matches.length);
}

function updateContextMeter() {
  const meter = $("#contextMeter");
  const usage = state.current ? state.contextBySession[state.current.id] : null;
  if (usage && usage.limit) {
    meter.textContent = `ctx ${formatTokens(usage.used)} / ${formatTokens(usage.limit)}`;
    meter.title = `Context window: ${Math.round((usage.pct ?? usage.used / usage.limit) * 100)}% used`;
    meter.classList.toggle("warning", (usage.pct ?? usage.used / usage.limit) >= 0.85);
  } else {
    meter.textContent = "ctx n/a";
    meter.title = "Context window size is not known yet";
    meter.classList.remove("warning");
  }
}

function isNearBottom(node = $("#messages")) {
  return node.scrollHeight - node.scrollTop - node.clientHeight <= FOLLOW_PX;
}

function updateJumpButton() {
  const messages = $("#messages");
  const hide = !messages.childNodes.length || isNearBottom(messages);
  $("#jumpLatest").classList.toggle("hidden", hide);
}

// Runs a DOM change; scrolls to the newest text only when the reader was already at the bottom.
function withFollow(change, force = false) {
  const messages = $("#messages");
  const follow = force || isNearBottom(messages);
  change();
  if (follow) messages.scrollTop = messages.scrollHeight;
  updateJumpButton();
}

function scrollToLatest() {
  const messages = $("#messages");
  messages.scrollTop = messages.scrollHeight;
  updateJumpButton();
}

function addToTranscript(node, force = false) {
  withFollow(() => {
    clearEmptyState($("#messages"));
    $("#messages").append(node);
  }, force);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function codeBlock(lang, code) {
  const wrap = el("div", "code-block");
  const head = el("div", "code-head");
  head.append(el("span", "code-lang", lang));
  const copy = el("button", "copy-btn", "Copy");
  copy.type = "button";
  copy.setAttribute("aria-label", `Copy ${lang} code`);
  copy.onclick = async () => {
    const ok = await copyText(code);
    copy.textContent = ok ? "Copied" : "Copy failed";
    setTimeout(() => (copy.textContent = "Copy"), 1500);
  };
  head.append(copy);
  const pre = el("pre");
  pre.append(el("code", null, code));
  wrap.append(head, pre);
  return wrap;
}

function linkNode(match) {
  const label = match[1];
  let url;
  try {
    url = new URL(match[2]);
  } catch {
    return document.createTextNode(match[0]);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return document.createTextNode(match[0]);
  const anchor = el("a", null, label);
  anchor.href = url.href;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  return anchor;
}

const INLINE_RULES = [
  { re: /`([^`\n]+)`/, make: (m) => el("code", null, m[1]) },
  { re: /\[([^\]\n]+)\]\(([^)\s]+)\)/, make: (m) => linkNode(m) },
  {
    re: /\*\*([^*\n]+?)\*\*/,
    make: (m) => {
      const node = el("strong");
      appendInline(node, m[1]);
      return node;
    },
  },
  {
    re: /(?<![\w*])\*([^*\n]+?)\*(?![\w*])/,
    make: (m) => {
      const node = el("em");
      appendInline(node, m[1]);
      return node;
    },
  },
  {
    re: /(?<![\w_])_([^_\n]+?)_(?![\w_])/,
    make: (m) => {
      const node = el("em");
      appendInline(node, m[1]);
      return node;
    },
  },
];

function appendInline(parent, text) {
  let rest = String(text ?? "");
  while (rest.length) {
    let best = null;
    for (const rule of INLINE_RULES) {
      const match = rule.re.exec(rest);
      if (match && (!best || match.index < best.match.index)) best = { match, rule };
    }
    if (!best) {
      parent.append(rest);
      break;
    }
    if (best.match.index > 0) parent.append(rest.slice(0, best.match.index));
    parent.append(best.rule.make(best.match));
    rest = rest.slice(best.match.index + best.match[0].length);
  }
}

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const LIST_UL = /^\s*[-*+]\s+(.*)$/;
const LIST_OL = /^\s*\d+[.)]\s+(.*)$/;
const FENCE_OPEN = /^\s*```\s*([^\s`]*)\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const HEADING = /^\s{0,3}(#{1,3})\s+(.*?)\s*#*\s*$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE = /^\s*>/;

function isTableStart(lines, i) {
  return i + 1 < lines.length && lines[i].includes("|") && TABLE_SEPARATOR.test(lines[i + 1]);
}

function startsBlock(lines, i) {
  const line = lines[i];
  return (
    FENCE_OPEN.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    LIST_UL.test(line) ||
    LIST_OL.test(line) ||
    isTableStart(lines, i)
  );
}

function splitRow(line) {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|")) text = text.slice(0, -1);
  return text.split("|").map((cell) => cell.trim());
}

// Builds block nodes for markdown text into container. Only DOM APIs and textContent: no innerHTML.
function renderBlocks(text, container) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const code = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE.test(lines[i])) {
        code.push(lines[i]);
        i += 1;
      }
      i += 1;
      container.append(codeBlock(fence[1] || "text", code.join("\n")));
      continue;
    }
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const node = el(`h${heading[1].length + 2}`);
      appendInline(node, heading[2]);
      container.append(node);
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      container.append(el("hr"));
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const quote = [];
      while (i < lines.length && QUOTE.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      const block = el("blockquote");
      renderBlocks(quote.join("\n"), block);
      container.append(block);
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = splitRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      const wrap = el("div", "table-wrap");
      const table = el("table");
      const thead = el("thead");
      const headRow = el("tr");
      for (const cell of head) {
        const th = el("th");
        appendInline(th, cell);
        headRow.append(th);
      }
      thead.append(headRow);
      table.append(thead);
      const tbody = el("tbody");
      for (const cells of rows) {
        const tr = el("tr");
        for (let c = 0; c < head.length; c += 1) {
          const td = el("td");
          appendInline(td, cells[c] ?? "");
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      wrap.append(table);
      container.append(wrap);
      continue;
    }
    if (LIST_UL.test(line) || LIST_OL.test(line)) {
      // Deeper indentation opens a list inside the last item, so numbering carries on after it.
      const open = [];
      const top = [];
      while (i < lines.length && (LIST_UL.test(lines[i]) || LIST_OL.test(lines[i]))) {
        const ordered = LIST_OL.test(lines[i]);
        const indent = lines[i].match(/^\s*/)[0].length;
        while (open.length && indent < open.at(-1).indent) open.pop();
        let level = open.at(-1);
        if (!level || indent > level.indent + 1 || level.ordered !== ordered) {
          if (level && indent <= level.indent + 1) open.pop();
          const parent = open.at(-1);
          level = { indent, ordered, list: el(ordered ? "ol" : "ul") };
          if (ordered) level.list.start = Number.parseInt(lines[i].trim(), 10) || 1;
          if (parent?.list.lastElementChild) parent.list.lastElementChild.append(level.list);
          else top.push(level.list);
          open.push(level);
        }
        const item = el("li");
        appendInline(item, (ordered ? LIST_OL : LIST_UL).exec(lines[i])[1]);
        level.list.append(item);
        i += 1;
      }
      container.append(...top);
      continue;
    }
    const para = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      para.push(lines[i]);
      i += 1;
    }
    const p = el("p");
    para.forEach((item, index) => {
      if (index) p.append(el("br"));
      appendInline(p, item);
    });
    container.append(p);
  }
}

function renderMarkdown(text, container) {
  container.replaceChildren();
  container.classList.add("md");
  renderBlocks(text, container);
}

function cancelLive() {
  if (state.livePending) cancelAnimationFrame(state.livePending);
  state.livePending = 0;
  state.liveText = "";
}

function startLive() {
  if (state.live) return;
  const wrap = el("div", "message assistant");
  wrap.append(el("div", "role", "assistant"));
  const body = el("div", "body md");
  wrap.append(body);
  addToTranscript(wrap);
  state.live = body;
  state.liveText = "";
}

// Streaming text is drawn at most once per animation frame.
function setLiveText(text) {
  state.liveText = text;
  if (!state.livePending) state.livePending = requestAnimationFrame(flushLive);
}

function flushLive() {
  state.livePending = 0;
  if (!state.live) return;
  const body = state.live;
  withFollow(() => renderMarkdown(state.liveText, body));
}

function appendMessage(role, text, force = false) {
  const wrap = el("div", `message ${role}`);
  wrap.append(el("div", "role", role));
  const body = el("div", role === "assistant" ? "body md" : "body");
  if (role === "assistant") renderMarkdown(text, body);
  else body.textContent = text;
  wrap.append(body);
  addToTranscript(wrap, force || role === "user");
  return body;
}

function appendToolCard(name, output, ok, force = false) {
  const card = el("div", `tool-card ${ok ? "ok" : "fail"}`);
  card.textContent = `${ok ? "ok" : "fail"} ${name}\n${output || ""}`;
  addToTranscript(card, force);
}

function appendPlan(plan, force = false) {
  const wrap = el("div", "message assistant");
  wrap.append(el("div", "role", "plan"));
  const body = el("div", "body plain");
  body.textContent = JSON.stringify(plan || {}, null, 2);
  wrap.append(body);
  addToTranscript(wrap, force);
}

function renderTodos() {
  const list = $("#todoList");
  list.replaceChildren();
  for (const todo of state.todos) {
    const item = el("div", "todo-item");
    const checkbox = el("span", "todo-checkbox");
    if (todo.status === "completed") checkbox.textContent = "✓";
    else if (todo.status === "in_progress") checkbox.textContent = "◐";
    else checkbox.textContent = "[ ]";
    item.append(checkbox);
    item.append(el("div", "todo-content", todo.content || ""));
    list.append(item);
  }
}

async function loadCommands() {
  try {
    const url = new URL(location.origin + "/v1/commands");
    if (state.projectRoot) url.searchParams.set("projectRoot", state.projectRoot);
    // The API names commands "/name"; the palette works with bare names.
    state.commands = (await req(url.pathname + url.search)).map((cmd) => ({ ...cmd, name: cmd.name.replace(/^\//, "") }));
  } catch {
    state.commands = [];
  }
}

function showCommandPalette(prefix) {
  if (!state.commands.length) return;
  const filtered = state.commands.filter((cmd) => cmd.name.startsWith(prefix.toLowerCase()));
  const list = $("#commandList");
  list.replaceChildren();
  for (let i = 0; i < filtered.length; i++) {
    const cmd = filtered[i];
    const item = el("button", "command-item");
    item.type = "button";
    item.setAttribute("role", "option");
    item.append(el("div", "command-name", `/${cmd.name}`));
    if (cmd.argumentHint) item.append(el("div", "command-hint", cmd.argumentHint));
    if (cmd.description) item.append(el("div", "command-desc", cmd.description));
    item.dataset.index = i;
    item.dataset.name = cmd.name;
    item.onclick = () => selectCommand(cmd.name, filtered);
    list.append(item);
  }
  state.paletteOpen = !!filtered.length;
  state.paletteFocused = 0;
  $("#commandPalette").classList.toggle("hidden", !state.paletteOpen);
  if (state.paletteOpen) list.children[0]?.classList.add("active");
}

async function selectCommand(cmdName, filtered) {
  const cmd = filtered.find((c) => c.name === cmdName);
  if (!cmd || !state.current) return;
  if (cmd.source === "builtin") {
    if (cmdName === "compact") {
      void handleCompact();
    } else if (cmdName === "rewind") {
      void handleRewind();
    } else if (cmdName === "fork") {
      void handleFork();
    } else if (cmdName === "todos") {
      $("#todoPanel").classList.toggle("hidden");
    } else if (cmdName === "trust") {
      $("#trustLabel").classList.toggle("hidden");
    } else if (cmdName === "mode") {
      $("#modeSelect").focus();
    } else if (cmdName === "init") {
      void handleInit();
    }
  } else {
    const args = $("#input").value.slice(1 + cmdName.length).trim();
    try {
      await req(`/v1/sessions/${state.current.id}/command`, {
        method: "POST",
        body: JSON.stringify({ name: cmdName, args }),
      });
    } catch (err) {
      toast(err.message, true);
    }
  }
  $("#input").value = "";
  state.paletteOpen = false;
  $("#commandPalette").classList.add("hidden");
  $("#input").focus();
}

async function handleFork() {
  if (!state.current) return;
  try {
    const session = await req(`/v1/sessions/${state.current.id}/fork`, { method: "POST", body: JSON.stringify({}) });
    await refreshSessions();
    await openSession(session.id);
    toast("forked");
  } catch (err) {
    toast(err.message, true);
  }
}

async function handleCompact() {
  if (!state.current) return;
  const focus = prompt("Compact with optional focus (press Enter for none):", "");
  if (focus === null) return;
  try {
    await req(`/v1/sessions/${state.current.id}/compact`, {
      method: "POST",
      body: JSON.stringify({ focus: focus || undefined }),
    });
    toast("compacting…");
  } catch (err) {
    toast(err.message, true);
  }
}

async function handleRewind() {
  if (!state.current) return;
  try {
    const checkpoints = await req(`/v1/sessions/${state.current.id}/checkpoints`);
    const list = $("#checkpointList");
    list.replaceChildren();
    if (checkpoints.length === 0) {
      list.append(el("p", "empty-state muted", "No checkpoints yet."));
      $("#rewindPanel").classList.remove("hidden");
      return;
    }
    for (const cp of checkpoints) {
      const item = el("div", "checkpoint-item");
      const info = el("div", "checkpoint-info");
      info.append(el("span", null, new Date(cp.createdAt).toLocaleString()));
      info.append(el("span", null, `${cp.files || 0} files`));
      if (cp.bashSideEffects) info.append(el("span", null, "⚠ side effects"));
      item.append(info);
      const buttons = el("div", "checkpoint-buttons");
      for (const scope of ["code", "conversation", "both"]) {
        const btn = el("button", "small", scope);
        btn.onclick = async () => {
          if (!confirm(`Rewind to ${new Date(cp.createdAt).toLocaleString()}?`)) return;
          try {
            const result = await req(`/v1/sessions/${state.current.id}/rewind`, {
              method: "POST",
              body: JSON.stringify({ checkpointId: cp.id, scope }),
            });
            toast(result.note || `rewound: ${result.eventsRemoved} events`);
            await openSession(state.current.id);
            $("#rewindPanel").classList.add("hidden");
          } catch (err) {
            toast(err.message, true);
          }
        };
        buttons.append(btn);
      }
      item.append(buttons);
      list.append(item);
    }
    $("#rewindPanel").classList.remove("hidden");
  } catch (err) {
    toast(err.message, true);
  }
}

async function handleInit() {
  if (!state.projectRoot) return;
  try {
    const result = await req("/v1/init", { method: "POST", body: JSON.stringify({ projectRoot: state.projectRoot }) });
    toast(result.written ? "INFAIX.md created" : "INFAIX.md already exists");
  } catch (err) {
    toast(err.message, true);
  }
}

function renderTranscript(events) {
  $("#messages").replaceChildren();
  state.live = null;
  cancelLive();
  resetCodePane();
  let lastCode = null;
  for (const event of events) {
    const payload = event.payload || {};
    if (event.type === "message.user") {
      appendMessage("user", payload.text || "", true);
    } else if (event.type === "message.assistant.final") {
      if (payload.content) appendMessage("assistant", payload.content, true);
    } else if (event.type === "tool.finished") {
      appendToolCard(payload.name || "tool", payload.output || "", payload.ok, true);
      if (CODE_PANE_TOOLS.has(payload.name)) lastCode = payload;
    } else if (event.type === "agent.settled" && payload.error) {
      appendMessage("assistant", `Run failed: ${payload.error}`, true);
    } else if (event.type === "hook.ran") {
      const status = payload.blocked ? `blocked: ${payload.reason || ""}` : "ran";
      appendMessage("assistant", `hook ${payload.event}: ${status}`, true);
    } else if (event.type === "model.switched") {
      appendMessage("assistant", String(payload.text || ""), true);
    } else if (event.type === "context.compacted") {
      appendMessage("assistant", `context compacted: ${payload.before || 0}→${payload.after || 0} tokens`, true);
    } else if (event.type === "session.rewound") {
      appendMessage("assistant", "rewound to checkpoint", true);
    } else if (event.type === "session.forked") {
      appendMessage("assistant", `forked from session ${payload.fromSessionId || "..."}`, true);
    } else if (event.type === "plan.proposed") {
      appendPlan(payload.plan, true);
    } else if (event.type === "mode.changed") {
      appendMessage("assistant", `mode: ${payload.mode || "?"}`, true);
    }
  }
  // Messages still sending in this session stay visible after a re-render.
  for (const item of state.pending) {
    if (item.sessionId === state.current?.id) addToTranscript(item.node, true);
  }
  if (lastCode) showCodePane(lastCode.name, lastCode.output || "", lastCode.ok);
  if (!$("#messages").childNodes.length) {
    $("#messages").append(el("p", "empty-state muted", "No messages yet."));
  }
  scrollToLatest();
}

// A session's run state lives in state.runs, so switching sessions shows that session's controls.
function isRunning(sessionId = state.current?.id) {
  return Boolean(sessionId) && state.runs.has(sessionId);
}

function syncRunControls() {
  const id = state.current?.id;
  const running = isRunning(id);
  const stopping = running && state.stopping.has(id);
  const send = $("#sendBtn");
  if (running) {
    send.type = "button";
    send.textContent = stopping ? "Stopping" : "Stop";
    send.className = "stop";
    send.disabled = stopping;
  } else {
    send.type = "submit";
    send.textContent = "Send";
    send.className = "";
    send.disabled = false;
  }
  const abort = $("#abortBtn");
  abort.textContent = stopping ? "Stopping" : "Stop";
  abort.disabled = !running || stopping;
  if (stopping) setStatus("stopping", "stopping");
  else if (running) setStatus("running", "running");
  else setStatus("idle", "idle");
}

function settleRun(sessionId) {
  state.runs.delete(sessionId);
  state.stopping.delete(sessionId);
}

async function stopRun() {
  const id = state.current?.id;
  if (!isRunning(id) || state.stopping.has(id)) return;
  state.stopping.add(id);
  syncRunControls();
  try {
    const result = await req(`/v1/sessions/${id}/abort`, { method: "POST" });
    // Nothing was running, so no agent.settled event will arrive.
    if (result && result.aborted === false) settleRun(id);
  } catch (err) {
    state.stopping.delete(id);
    toast(err.message, true);
  }
  syncRunControls();
}

function overlayOpen() {
  return (
    !$("#tokenGate").classList.contains("hidden") ||
    state.paletteOpen ||
    state.mentionOpen ||
    !$("#commandPalette").classList.contains("hidden") ||
    !$("#mentionPalette").classList.contains("hidden") ||
    !$("#todoPanel").classList.contains("hidden") ||
    !$("#rewindPanel").classList.contains("hidden") ||
    state.cmdk.open ||
    document.querySelector("dialog[open]") !== null
  );
}

function closeOverlays() {
  state.paletteOpen = false;
  state.mentionOpen = false;
  $("#commandPalette").classList.add("hidden");
  $("#mentionPalette").classList.add("hidden");
  $("#todoPanel").classList.add("hidden");
  $("#rewindPanel").classList.add("hidden");
}

function showComposerError(message, retry = false) {
  $("#composerErrorText").textContent = `Message not sent. ${message}`;
  $("#retryOrder").classList.toggle("hidden", !retry);
  $("#composerError").classList.remove("hidden");
}

function clearComposerError() {
  state.restingText = "";
  $("#composerErrorText").textContent = "";
  $("#retryOrder").classList.add("hidden");
  $("#composerError").classList.add("hidden");
}

// Prefetch: a transcript fetched on hover or focus waits in memory until the row is opened.
function schedulePrefetch(id) {
  cancelPrefetch();
  state.prefetchTimer = setTimeout(() => {
    state.prefetchTimer = 0;
    void prefetchTranscript(id);
  }, PREFETCH_DELAY_MS);
}

function cancelPrefetch() {
  clearTimeout(state.prefetchTimer);
  state.prefetchTimer = 0;
}

async function prefetchTranscript(id) {
  if (state.transcripts.has(id)) return;
  try {
    state.transcripts.set(id, await req(`/v1/sessions/${id}/transcript`));
  } catch {
    // A failed prefetch is silent; opening the row fetches again.
  }
}

function sameTranscript(a, b) {
  const last = (events) => events[events.length - 1]?.id;
  return a.events.length === b.events.length && last(a.events) === last(b.events);
}

let opening = 0;

async function openSession(id) {
  cancelPrefetch();
  // A slow answer for the chat you left must not take the place of the one you are in: the next message would go there.
  const mine = ++opening;
  const cached = state.transcripts.get(id);
  if (cached) {
    state.current = cached.session;
    $("#sessionTitle").textContent = cached.session.title || "Session";
    renderTranscript(cached.events || []);
  }
  const messages = $("#messages");
  setRefreshing("transcript", true);
  let data = cached;
  try {
    data = await req(`/v1/sessions/${id}/transcript`);
    if (mine !== opening) return;
    setStaleNote(messages, "");
    if (!cached || !sameTranscript(cached, data)) {
      state.transcripts.set(id, data);
      state.current = data.session;
      renderTranscript(data.events || []);
    } else {
      state.transcripts.set(id, data);
    }
  } catch (err) {
    if (mine !== opening) return;
    if (!cached) {
      setRefreshing("transcript", false);
      throw err;
    }
    setStaleNote(messages, err.message);
  }
  setRefreshing("transcript", false);
  state.current = data.session;
  $("#sessionTitle").textContent = data.session.title || "Session";
  await refreshSessions();
  if (mine !== opening) return;
  void refreshChanges().catch(() => undefined);
  syncRunControls();

  // Project of this session: root for /commands and /init, id for trust.
  state.projectId = data.session.projectId || "";
  state.projectRoot = "";
  if (state.projectId) {
    try {
      const projects = await req("/v1/projects");
      if (mine !== opening) return;
      setProjectRoot((projects.find((p) => p.id === state.projectId) || {}).rootPath || "");
      state.filePath = "";
      void refreshFiles();
      const trust = await req(`/v1/projects/${state.projectId}/trust`);
      if (mine !== opening) return;
      $("#trustToggle").checked = Boolean(trust.trusted);
      $("#trustLabel").classList.remove("hidden");
    } catch {
      $("#trustLabel").classList.add("hidden");
    }
  } else {
    $("#trustLabel").classList.add("hidden");
  }

  void loadCommands();
  updateContextMeter();
  state.missions = [];
  void refreshMissions();

  // Enable session-specific actions
  $("#forkBtn").disabled = false;
  $("#compactBtn").disabled = false;
  $("#rewindBtn").disabled = false;

  // Load todos
  try {
    const todos = await req(`/v1/sessions/${id}/todos`);
    if (mine !== opening) return;
    state.todos = todos;
    renderTodos();
    $("#todoPanel").classList.toggle("hidden", !state.todos.length);
  } catch {
    if (mine !== opening) return;
    state.todos = [];
    $("#todoPanel").classList.add("hidden");
  }

  setStatus(isRunning(id) ? "running" : "idle", isRunning(id) ? "running" : "idle");
}

async function newSession() {
  const body = state.projectRoot ? { projectRoot: state.projectRoot } : {};
  const session = await req("/v1/sessions", { method: "POST", body: JSON.stringify(body) });
  await refreshSessions();
  await openSession(session.id);
  $("#input").focus();
}

async function send(text) {
  if (!text.trim()) return;
  clearComposerError();
  try {
    if (!state.current) await newSession();
  } catch (err) {
    showComposerError(err.message);
    return;
  }
  const id = state.current.id;
  if (isRunning(id)) return;
  const input = $("#input");
  // Optimistic: the message shows at once, marked Sending. message.user replaces it later.
  const item = { sessionId: id, text, node: pendingNode(text) };
  state.pending.push(item);
  addToTranscript(item.node, true);
  input.value = "";
  state.runs.add(id);
  syncRunControls();
  // The same unsent text reuses its key after a network failure or timeout.
  const reuse = state.sendAttempt && state.sendAttempt.sessionId === id && state.sendAttempt.text === text;
  const key = reuse ? state.sendAttempt.key : newKey();
  state.sendAttempt = { sessionId: id, text, key };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    await req(`/v1/sessions/${id}/messages`, {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ text, skills: state.pinned.slice() }),
      signal: controller.signal,
    });
    state.sendAttempt = null;
  } catch (err) {
    removePending(item);
    state.runs.delete(id);
    // The text goes back in the box so it can be sent again.
    if (!input.value) input.value = text;
    if (!err.network) state.sendAttempt = null;
    state.restingText = err.details?.resting ? text : "";
    showComposerError(err.message, Boolean(err.details?.resting));
    // Every model may be resting: show who and until when in Settings, Models and the model list.
    void refreshOrder();
    syncRunControls();
  } finally {
    clearTimeout(timer);
  }
}

function pendingNode(text) {
  const wrap = el("div", "message user pending");
  wrap.append(el("div", "role", "user · Sending"));
  wrap.append(el("div", "body", text));
  return wrap;
}

function removePending(item) {
  const index = state.pending.indexOf(item);
  if (index !== -1) state.pending.splice(index, 1);
  item.node.remove();
}

function handleEvent(event) {
  const payload = event.payload || {};
  const sid = event.sessionId;
  // Chat lines belong to the open session only: no session open means no lines, and other sessions stay out.
  const forCurrent = Boolean(state.current) && sid === state.current.id;

  if (event.type === "session.created") {
    void refreshSessions();
    return;
  }
  if (event.type === "context.usage") {
    if (sid) state.contextBySession[sid] = payload;
    if (forCurrent) updateContextMeter();
    return;
  }
  if (event.type === "todo.updated") {
    if (forCurrent) {
      state.todos = payload.todos || [];
      renderTodos();
      $("#todoPanel").classList.toggle("hidden", !state.todos.length);
    }
    return;
  }
  if (event.type === "mode.changed") {
    if (forCurrent) {
      $("#modeSelect").value = payload.mode || "default";
      appendMessage("assistant", `mode: ${payload.mode || "?"}`);
    }
    return;
  }
  if (event.type === "mission.updated") {
    upsertMission(payload.mission);
    return;
  }
  if (event.type === "approval.requested" || event.type === "approval.decided") {
    void refreshApprovals().catch(() => undefined);
    return;
  }
  if (event.type === "usage.recorded") {
    void refreshUsage().catch(() => undefined);
    return;
  }
  if (event.type === "agent.settled") {
    if (sid) settleRun(sid);
    if (forCurrent) {
      if (state.live && state.liveText) {
        // Draw text that arrived after the last frame, then stop the frame loop.
        const body = state.live;
        const text = state.liveText;
        cancelLive();
        withFollow(() => renderMarkdown(text, body));
      } else {
        cancelLive();
      }
      state.live = null;
      syncRunControls();
      if (payload.error) appendMessage("assistant", `Run failed: ${payload.error}`);
      else if (payload.aborted) appendMessage("assistant", "Run stopped.");
    }
    void refreshSessions();
    void refreshUsage().catch(() => undefined);
    void refreshChanges().catch(() => undefined);
    void refreshOrder();
    return;
  }

  // Resting models are shared by every chat: a switch refreshes the order even in a chat that is not open.
  if (event.type === "model.switched") void refreshOrder();

  if (!forCurrent) return;

  if (event.type === "message.user") {
    // The real event replaces the optimistic copy of the same text, so it never shows twice.
    const index = state.pending.findIndex((item) => item.sessionId === sid && item.text === payload.text);
    if (index !== -1) removePending(state.pending[index]);
    appendMessage("user", payload.text || "", true);
    return;
  }
  if (event.type === "message.assistant.delta") {
    startLive();
    setLiveText(state.liveText + (payload.text || ""));
    return;
  }
  if (event.type === "message.assistant.final") {
    if (state.live) {
      const body = state.live;
      const text = payload.content || state.liveText;
      cancelLive();
      state.live = null;
      withFollow(() => renderMarkdown(text, body));
    } else if (payload.content) {
      appendMessage("assistant", payload.content);
    }
    return;
  }
  if (event.type === "tool.requested") {
    appendToolCard(payload.name || "tool", "running…", true);
    return;
  }
  if (event.type === "tool.finished") {
    appendToolCard(payload.name || "tool", payload.output || "", payload.ok);
    showCodePane(payload.name || "", payload.output || "", payload.ok);
    if (payload.name === "write" || payload.name === "edit" || payload.name === "multi_edit") {
      void refreshChanges().catch(() => undefined);
    }
    return;
  }
  if (event.type === "tool.denied") {
    appendToolCard(payload.name || "tool", `denied: ${payload.reason || ""}`, false);
    return;
  }
  if (event.type === "hook.ran") {
    const status = payload.blocked ? `blocked: ${payload.reason || ""}` : "ran";
    appendMessage("assistant", `hook ${payload.event}: ${status}`);
    return;
  }
  if (event.type === "model.switched") {
    // Only the open session reaches here (forCurrent); a switch in another chat stays out of this one.
    appendMessage("assistant", String(payload.text || ""));
    return;
  }
  if (event.type === "context.compacted") {
    appendMessage("assistant", `context compacted: ${payload.before || 0}→${payload.after || 0} tokens`);
    return;
  }
  if (event.type === "session.rewound") {
    appendMessage("assistant", "rewound to checkpoint");
    return;
  }
  if (event.type === "session.forked") {
    appendMessage("assistant", `forked from session ${payload.fromSessionId || "..."}`);
    return;
  }
  if (event.type === "plan.proposed") {
    appendPlan(payload.plan);
  }
}

// Command menu (Ctrl+K): actions, sessions and the engine's commands in one search.
function menuEntries(query) {
  const actions = [
    { kind: "Action", label: "New session", run: () => void newSession().catch((err) => toast(err.message, true)) },
    { kind: "Action", label: "Show Files", run: () => showRail("files") },
    { kind: "Action", label: "Show Sessions", run: () => showRail("sessions") },
    { kind: "Action", label: "Show Changes", run: () => showRail("changes") },
    { kind: "Action", label: "Show Tools", run: () => showRail("tools") },
    { kind: "Action", label: "Open Providers", run: () => showTab("providers") },
    { kind: "Action", label: "Open Approvals", run: () => showTab("approvals") },
    { kind: "Action", label: "Open Models", run: () => showTab("models") },
    { kind: "Action", label: "Open Usage", run: () => showTab("usage") },
    { kind: "Action", label: "Open Missions", run: () => showTab("missions") },
    { kind: "Action", label: "Open Skills", run: () => showTab("skills") },
    { kind: "Action", label: "Open Doctor", run: () => showTab("doctor") },
    { kind: "Action", label: "Sync models", run: () => $("#syncModels").click() },
    { kind: "Action", label: "Focus the message box", run: () => $("#input").focus() },
    { kind: "Action", label: "Jump to latest message", run: () => scrollToLatest() },
    { kind: "Action", label: "Stop the run", key: "Esc", run: () => void stopRun(), enabled: () => isRunning() && !state.stopping.has(state.current?.id) },
  ];
  const sessions = state.sessions.map((session) => ({
    kind: "Session",
    label: session.title || "Untitled",
    run: () => void openSession(session.id).catch((err) => toast(err.message, true)),
  }));
  const commands = state.commands.map((cmd) => ({
    kind: "Command",
    label: cmd.name,
    detail: cmd.description || "",
    run: () => void selectCommand(cmd.name, state.commands),
    enabled: () => Boolean(state.current),
  }));
  const needle = query.trim().toLowerCase();
  // An exact name first, then names that contain it, then descriptions.
  const rank = (entry) => {
    const label = entry.label.toLowerCase().replace(/^\//, "");
    return label === needle.replace(/^\//, "") ? 0 : label.includes(needle.replace(/^\//, "")) ? 1 : 2;
  };
  return [...actions, ...sessions, ...commands]
    .filter((entry) => entry.enabled?.() !== false && (!needle || rank(entry) < 2 || (entry.detail || "").toLowerCase().includes(needle)))
    .sort((a, b) => (needle ? rank(a) - rank(b) : 0));
}

function renderMenu() {
  const list = $("#cmdkList");
  const items = menuEntries($("#cmdkInput").value);
  state.cmdk.items = items;
  state.cmdk.index = Math.min(state.cmdk.index, Math.max(0, items.length - 1));
  list.replaceChildren();
  items.forEach((entry, i) => {
    const row = el("li", "cmdk-item");
    row.id = `cmdk-${i}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", i === state.cmdk.index ? "true" : "false");
    row.append(el("span", "cmdk-kind", entry.kind), el("span", "cmdk-label", entry.label));
    if (entry.detail) row.append(el("span", "cmdk-detail muted", entry.detail));
    if (entry.key) row.append(el("kbd", null, entry.key));
    row.addEventListener("pointerdown", (event) => event.preventDefault());
    row.onclick = () => runMenuItem(i);
    list.append(row);
  });
  $("#cmdkEmpty").classList.toggle("hidden", items.length > 0);
  const input = $("#cmdkInput");
  if (items.length) input.setAttribute("aria-activedescendant", `cmdk-${state.cmdk.index}`);
  else input.removeAttribute("aria-activedescendant");
}

function moveMenu(step) {
  const count = state.cmdk.items.length;
  if (!count) return;
  state.cmdk.index = (state.cmdk.index + step + count) % count;
  renderMenu();
  document.getElementById(`cmdk-${state.cmdk.index}`)?.scrollIntoView({ block: "nearest" });
}

function runMenuItem(index) {
  const entry = state.cmdk.items[index];
  if (!entry) return;
  closeMenu(false);
  entry.run();
}

function openMenu() {
  if (state.cmdk.open) return;
  state.cmdk.open = true;
  state.cmdk.returnTo = document.activeElement;
  state.cmdk.index = 0;
  const input = $("#cmdkInput");
  input.value = "";
  $("#cmdk").classList.remove("hidden");
  $("#cmdk").style.transform = "";
  renderMenu();
  input.focus();
  void loadCommands().then(() => state.cmdk.open && renderMenu());
}

// Closing returns focus to the element that had it when the menu opened.
function closeMenu(restoreFocus = true) {
  if (!state.cmdk.open) return;
  state.cmdk.open = false;
  $("#cmdk").classList.add("hidden");
  $("#cmdk").style.transform = "";
  $("#cmdk").style.transition = "";
  const back = state.cmdk.returnTo;
  state.cmdk.returnTo = null;
  if (restoreFocus && back && back.isConnected) back.focus();
}

// Sheet drag: the sheet follows the pointer, can be grabbed mid-spring, and springs back when released early.
function wireSheet(sheet, grab, onDismiss) {
  let drag = null;
  const motion = reducedMotion.matches ? "0ms" : "420ms";
  grab.addEventListener("pointerdown", (event) => {
    const transform = getComputedStyle(sheet).transform;
    const base = transform && transform !== "none" ? new DOMMatrixReadOnly(transform).m42 : 0;
    sheet.style.transition = "none";
    sheet.style.transform = `translateY(${base}px)`;
    drag = { id: event.pointerId, startY: event.clientY, base, offset: base, lastY: event.clientY, lastT: performance.now(), v: 0, height: sheet.offsetHeight };
    grab.setPointerCapture(event.pointerId);
  });
  grab.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const offset = Math.max(0, drag.base + (event.clientY - drag.startY));
    const now = performance.now();
    drag.v = (event.clientY - drag.lastY) / Math.max(1, now - drag.lastT);
    drag.lastY = event.clientY;
    drag.lastT = now;
    drag.offset = offset;
    sheet.style.transform = `translateY(${offset}px)`;
  });
  const release = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const { offset, v, height } = drag;
    drag = null;
    if (offset > height * 0.35 || v > 0.6) {
      sheet.style.transition = `transform ${reducedMotion.matches ? 0 : 180}ms ease-in`;
      sheet.style.transform = `translateY(${height + 24}px)`;
      setTimeout(onDismiss, reducedMotion.matches ? 0 : 180);
    } else {
      sheet.style.transition = `transform ${motion} cubic-bezier(0.2, 1.4, 0.4, 1)`;
      sheet.style.transform = "translateY(0)";
    }
  };
  grab.addEventListener("pointerup", release);
  grab.addEventListener("pointercancel", release);
}

function wireTooltips() {
  const show = (event) => {
    const target = event.target.closest?.("[data-key]");
    if (target) showTip(target);
  };
  const hide = (event) => {
    if (event.target.closest?.("[data-key]")) hideTip();
  };
  document.addEventListener("pointerover", show);
  document.addEventListener("pointerout", hide);
  document.addEventListener("focusin", show);
  document.addEventListener("focusout", hide);
}

function subscribe() {
  state.source?.abort();
  const stop = (state.source = new AbortController());
  void followEvents(stop.signal);
}

/** Like EventSource, which cannot send a header: the token stays out of the address. */
async function followEvents(signal) {
  // "now" on the first connect: init() subscribes before its first loads, so startup events are not missed.
  let last = "now";
  while (!signal.aborted) {
    try {
      const headers = { authorization: `Bearer ${state.token}`, "last-event-id": last };
      const response = await fetch("/v1/events", { headers, signal });
      if (response.status === 401) return showTokenGate("The token is no longer valid");
      if (!response.ok) throw new Error(String(response.status));
      setStatus(isRunning() ? "running" : "idle", isRunning() ? "running" : "idle");
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      for (let rest = ""; ; ) {
        const { done, value } = await reader.read();
        if (done) break;
        const blocks = (rest + value).split("\n\n");
        rest = blocks.pop();
        for (const block of blocks) {
          const data = block.split("\n").find((line) => line.startsWith("data: "));
          if (!data) {
            // Only a place in the stream: where to go on from after a break.
            const place = block.split("\n").find((line) => line.startsWith("id: "));
            if (place) last = place.slice(4);
            continue;
          }
          try {
            const event = JSON.parse(data.slice(6));
            // Only stored events can be found again after a break.
            if (event.durable) last = event.id;
            handleEvent(event);
          } catch {
            // ignore malformed event
          }
        }
      }
    } catch {
      // the engine is away: try again below
    }
    if (signal.aborted) return;
    setStatus("error", "reconnecting");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function init() {
  $("#tokenGate").classList.add("hidden");
  // Follow events before the first loads, so events that arrive during startup are not lost.
  subscribe();
  setEmptyState($("#sessionList"), "Loading sessions.");
  setEmptyState($("#modelsList"), "Loading models.");
  setEmptyState($("#approvalsList"), "Loading approvals.");
  $("#usageSummary").textContent = "Loading usage.";
  try {
    await refreshSessions();
    await refreshModels();
    await refreshSettings();
    await refreshProviders();
    await refreshApprovals();
    await refreshUsage();
  } catch (err) {
    // A failed start is not a live page: stop the stream until the page is loaded again.
    state.source?.abort();
    if (err.message !== "unauthorized") {
      toast(err.message, true);
      setEmptyState($("#sessionList"), err.message);
    }
    return;
  }
  const savedRoot = sessionStorage.getItem("infaix_project") || "";
  if (savedRoot) setProjectRoot(savedRoot);
  if (state.sessions.length > 0) await openSession(state.sessions[0].id);
  else await newSession();
  if (state.projectRoot) await refreshFiles();
  setStatus(isRunning() ? "running" : "idle", isRunning() ? "running" : "idle");
}

// Arrow keys, Home and End move between tabs in a tablist.
function wireTablist(list) {
  list.addEventListener("keydown", (event) => {
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    const index = tabs.indexOf(document.activeElement);
    if (index === -1) return;
    let next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % tabs.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    if (next === null) return;
    event.preventDefault();
    tabs[next].focus();
    tabs[next].click();
  });
}

function wire() {
  $("#tokenForm").addEventListener("submit", (event) => {
    event.preventDefault();
    state.token = $("#tokenInput").value.trim();
    sessionStorage.setItem("infaix_token", state.token);
    void init();
  });

  $("#newSession").onclick = () => void newSession().catch((err) => toast(err.message, true));
  $("#doctorBtn").onclick = () => showTab("doctor");
  $("#keysBtn").onclick = () => showTab("providers");
  applyTheme(localStorage.getItem("infaix_theme") || "brand");
  $("#themeSelect").onchange = (event) => withTransition(() => applyTheme(event.target.value));
  $("#toggleExplorer").onclick = () => {
    const collapsed = document.body.classList.toggle("explorer-collapsed");
    $("#toggleExplorer").setAttribute("aria-pressed", collapsed ? "true" : "false");
    $("#toggleExplorer").textContent = collapsed ? "Show side" : "Hide side";
  };
  $("#toggleAgent").onclick = () => {
    const collapsed = document.body.classList.toggle("agent-collapsed");
    $("#toggleAgent").setAttribute("aria-pressed", collapsed ? "true" : "false");
    $("#toggleAgent").textContent = collapsed ? "Show chat" : "Hide chat";
  };
  $("#viewFileBtn").onclick = () => setEditorMode("file");
  $("#viewDiffBtn").onclick = () => {
    if (state.changes.length === 0) {
      toast("No AI file changes to compare yet.");
      return;
    }
    const current = state.changes.find((change) => change.path === state.activeChange) || state.changes[0];
    showChange(current);
  };
  $("#refreshChanges").onclick = () => void refreshChanges().catch((err) => toast(err.message, true));
  for (const chip of document.querySelectorAll(".token-chip")) {
    chip.onclick = () => showTab("usage");
  }
  $("#openFolder").onclick = () => void openWorkspace($("#projectPath").value).catch((err) => toast(err.message, true));
  $("#browseFolder").onclick = () => void browseWorkspace().catch((err) => toast(err.message, true));
  $("#projectPath").addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void openWorkspace($("#projectPath").value).catch((err) => toast(err.message, true));
    }
  });
  $("#filesUp").onclick = () => {
    if (!state.filePath) return;
    const parts = state.filePath.replace(/\\/g, "/").split("/").filter(Boolean);
    parts.pop();
    state.filePath = parts.join("/");
    void refreshFiles().catch((err) => toast(err.message, true));
  };
  $("#openKeysFolder").onclick = () => void openKeysFolder().catch((err) => toast(err.message, true));
  $("#reloadKeys").onclick = () => void reloadKeys().catch((err) => toast(err.message, true));
  for (const tab of document.querySelectorAll(".activity [data-rail]")) {
    tab.onclick = () => withTransition(() => showRail(tab.dataset.rail));
  }
  const pickerColumn = $("#providerColumn");
  pickerColumn.addEventListener("pointermove", (event) => {
    const now = { x: event.clientX, y: event.clientY };
    const rect = $("#modelsList").getBoundingClientRect();
    // Leaving the safe triangle applies the row the pointer was heading to.
    if (state.picker.pending && !(state.picker.last && inSafeTriangle(now, state.picker.last, rect))) {
      const id = state.picker.pending;
      state.picker.pending = null;
      selectPickerProvider(id);
    }
    state.picker.last = now;
  });
  pickerColumn.addEventListener("pointerleave", () => {
    state.picker.last = null;
    if (state.picker.pending) {
      const id = state.picker.pending;
      state.picker.pending = null;
      selectPickerProvider(id);
    }
  });
  wireTablist($(".activity-tabs"));
  wireTablist($("#toolsRail .tabs"));
  wireTablist($("#editorTabs"));

  $("#composer").addEventListener("submit", (event) => {
    event.preventDefault();
    if (isRunning()) return;
    void send($("#input").value);
  });

  $("#input").addEventListener("keydown", (event) => {
    // Enter makes a new line. Ctrl+Enter sends, and Enter still picks a command from the open list.
    if (event.key === "Enter" && !event.shiftKey && (event.ctrlKey || event.metaKey || state.paletteOpen)) {
      event.preventDefault();
      if (state.paletteOpen) {
        const active = $("#commandList .command-item.active");
        if (active) {
          void selectCommand(active.dataset.name, state.commands);
        }
      } else if (!isRunning()) {
        $("#composer").requestSubmit();
      }
    } else if (event.key === "ArrowDown" && state.paletteOpen) {
      event.preventDefault();
      const items = document.querySelectorAll(".command-item");
      state.paletteFocused = Math.min(state.paletteFocused + 1, items.length - 1);
      items.forEach((item, i) => item.classList.toggle("active", i === state.paletteFocused));
    } else if (event.key === "ArrowUp" && state.paletteOpen) {
      event.preventDefault();
      const items = document.querySelectorAll(".command-item");
      state.paletteFocused = Math.max(state.paletteFocused - 1, 0);
      items.forEach((item, i) => item.classList.toggle("active", i === state.paletteFocused));
    } else if (event.key === "Escape") {
      // Closing an open panel or palette here also stops the document-level Esc (stop run).
      if (overlayOpen()) {
        event.preventDefault();
        closeOverlays();
      }
    }
  });

  // Esc stops the run only when no panel, palette, dialog or token gate is open.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (overlayOpen()) return;
    if (!isRunning() || state.stopping.has(state.current?.id)) return;
    event.preventDefault();
    void stopRun();
  });

  $("#input").addEventListener("input", (event) => {
    const text = event.target.value;
    if (text.startsWith("/") && !text.includes(" ")) {
      const prefix = text.slice(1);
      void loadCommands();
      showCommandPalette(prefix);
      state.mentionOpen = false;
      $("#mentionPalette").classList.add("hidden");
    } else {
      state.paletteOpen = false;
      $("#commandPalette").classList.add("hidden");
      const partial = mentionQuery(text);
      if (partial !== null) void showMentionPalette(partial).catch(() => undefined);
      else {
        state.mentionOpen = false;
        $("#mentionPalette").classList.add("hidden");
      }
    }
  });

  $("#messages").addEventListener("scroll", updateJumpButton, { passive: true });
  $("#jumpLatest").onclick = scrollToLatest;

  $("#approvalBanner").onclick = () => {
    const card = $("#approvalCard");
    if (card.classList.contains("hidden")) return;
    card.focus();
  };
  $("#approvalAllow").onclick = () => void decideApproval($("#approvalCard").dataset.id, true);
  $("#approvalDeny").onclick = () => void decideApproval($("#approvalCard").dataset.id, false);
  $("#approvalCard").addEventListener("keydown", (event) => {
    if (event.target.closest("input, textarea, select, [contenteditable]")) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (key !== "y" && key !== "n") return;
    event.preventDefault();
    if (event.repeat) return;
    void decideApproval($("#approvalCard").dataset.id, key === "y");
  });

  $("#modelSelect").addEventListener("change", (event) => void selectModel(event.target.value));

  $("#modeSelect").addEventListener("change", async (event) => {
    try {
      await req("/v1/settings", { method: "PUT", body: JSON.stringify({ mode: event.target.value }) });
      state.settings.mode = event.target.value;
      if (state.current) {
        await req(`/v1/sessions/${state.current.id}/mode`, {
          method: "PUT",
          body: JSON.stringify({ mode: event.target.value }),
        });
      }
      toast(`mode: ${event.target.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $("#forkBtn").onclick = () => void handleFork().catch((err) => toast(err.message, true));
  $("#compactBtn").onclick = () => void handleCompact().catch((err) => toast(err.message, true));
  $("#rewindBtn").onclick = () => void handleRewind().catch((err) => toast(err.message, true));

  document.getElementById("todoPanel").querySelector(".close-btn").onclick = () => {
    $("#todoPanel").classList.add("hidden");
    showUndo("Todos hidden.", () => $("#todoPanel").classList.remove("hidden"));
  };
  document.getElementById("rewindPanel").querySelector(".close-btn").onclick = () => {
    $("#rewindPanel").classList.add("hidden");
    showUndo("Checkpoints hidden.", () => $("#rewindPanel").classList.remove("hidden"));
  };

  $("#trustToggle").addEventListener("change", async (event) => {
    if (!state.projectId) return;
    if (
      event.target.checked &&
      !confirm("Trusting runs this repo's hooks, custom commands and subagents. Trust this project?")
    ) {
      event.target.checked = false;
      return;
    }
    try {
      await req(`/v1/projects/${state.projectId}/trust`, {
        method: "PUT",
        body: JSON.stringify({ trusted: event.target.checked }),
      });
      toast(event.target.checked ? "trusted" : "untrusted");
    } catch (err) {
      event.target.checked = !event.target.checked;
      toast(err.message, true);
    }
  });

  $("#abortBtn").onclick = () => void stopRun();

  $("#retryOrder").onclick = async () => {
    const text = state.restingText;
    try {
      await req("/v1/models/order/wake", { method: "POST", body: JSON.stringify({}) });
      clearComposerError();
      await refreshOrder();
      // The words that could not go out are still in the box: send them again on Automatic.
      if (text && $("#input").value === text) void send(text);
    } catch (err) {
      toast(err.message, true);
    }
  };

  $("#wakeOrder").onclick = async () => {
    try {
      await req("/v1/models/order/wake", { method: "POST", body: JSON.stringify({}) });
      await refreshOrder();
      state.orderSaid = { ok: true, text: "Every model in your order can be asked again." };
      renderOrder();
      toast("Every model in your order can be asked again.");
    } catch (err) {
      toast(err.message, true);
    }
  };

  $("#syncModels").onclick = async () => {
    $("#modelHint").textContent = "syncing…";
    try {
      const result = await req("/v1/models/sync", { method: "POST", body: JSON.stringify({}) });
      $("#modelHint").textContent = `${result.results?.length ?? 0} provider(s) synced`;
      await refreshModels();
      await refreshSettings();
    } catch (err) {
      $("#modelHint").textContent = "sync failed";
      toast(err.message, true);
    }
  };

  $("#providerForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const body = {
      kind: $("#providerKind").value,
      name: $("#providerName").value.trim() || undefined,
      baseUrl: $("#providerBaseUrl").value.trim() || undefined,
      apiKey: $("#providerKey").value.trim() || undefined,
    };
    try {
      const result = await req("/v1/providers", { method: "POST", body: JSON.stringify(body) });
      $("#providerKey").value = "";
      toast(result.syncError ? `added; sync failed: ${result.syncError}` : `added ${body.kind} (${result.synced ?? 0} models)`);
      await refreshProviders();
      await refreshModels();
      await refreshSettings();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $("#runDoctor").onclick = async () => {
    const list = $("#doctorList");
    list.replaceChildren(el("div", "muted", "running…"));
    try {
      const result = await req("/v1/doctor");
      list.replaceChildren();
      const checks = result.checks || [];
      if (checks.length === 0) {
        setEmptyState(list, "Doctor returned no checks.");
        return;
      }
      for (const check of checks) {
        const card = el("div", "card");
        card.append(el("div", null, `${check.ok ? "ok" : "fail"} · ${check.name}`));
        card.append(el("div", "mono", String(check.detail ?? "")));
        list.append(card);
      }
    } catch (err) {
      setEmptyState(list, err.message);
    }
  };

  $("#refreshMissions").onclick = () => void refreshMissions();
  $("#missionForm").addEventListener("submit", (event) => void startMission(event));
  $("#skillSearch").addEventListener("input", () => {
    state.skillLimit = SKILL_PAGE;
    renderSkills();
  });
  $("#skillSource").addEventListener("change", (event) => {
    state.skillSource = event.target.value;
    state.skillLimit = SKILL_PAGE;
    renderSkills();
  });
  $("#skillsMore").onclick = () => {
    state.skillLimit += SKILL_PAGE;
    renderSkills();
  };

  // Command menu and shortcuts.
  $("#cmdkBtn").onclick = () => openMenu();
  $("#cmdkInput").addEventListener("input", () => {
    state.cmdk.index = 0;
    renderMenu();
  });
  $("#cmdkInput").addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveMenu(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveMenu(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      runMenuItem(state.cmdk.index);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeMenu(true);
    } else if (event.key === "Tab") {
      // Focus stays in the menu while it is open.
      event.preventDefault();
    }
  });
  wireSheet($("#cmdk"), $("#cmdkGrab"), () => closeMenu(true));
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (state.cmdk.open) closeMenu(true);
      else if ($("#tokenGate").classList.contains("hidden")) openMenu();
    }
  });
  wireTooltips();

  $("#undoBtn").onclick = () => {
    const undo = state.undo;
    hideUndo();
    undo?.();
  };

  for (const tab of document.querySelectorAll(".tabs [data-tab]")) {
    tab.onclick = () => withTransition(() => showTab(tab.dataset.tab));
  }

  $("#approvalBanner").setAttribute("aria-controls", "approvalCard");
}

state.token = tokenFromUrl();
applyTheme(localStorage.getItem("infaix_theme") || "brand");
wire();
if (state.token) void init();
else showTokenGate();
