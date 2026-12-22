const $ = (selector) => document.querySelector(selector);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const state = {
  token: "",
  sessions: [],
  current: null,
  settings: null,
  models: [],
  providers: [],
  approvals: [],
  usage: [],
  source: null,
  live: null,
  running: false,
  todos: [],
  contextPct: null,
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
};

const CODE_PANE_TOOLS = new Set(["write", "edit", "multi_edit", "read", "bash", "ls"]);

function clearEmptyState(container) {
  container.querySelector(".empty-state")?.remove();
}

function setEmptyState(container, text) {
  container.replaceChildren(el("p", "empty-state muted", text));
}

const THEMES = ["hermes", "studio", "ocean", "sky", "tree", "city", "cyberpunk", "gaming"];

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
  const theme = THEMES.includes(name) ? name : "hermes";
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("infaix_theme", theme);
  const select = $("#themeSelect");
  if (select) select.value = theme;
}

function setEditorMode(mode) {
  state.editorMode = mode === "diff" ? "diff" : "file";
  $("#viewFileBtn").classList.toggle("active", state.editorMode === "file");
  $("#viewDiffBtn").classList.toggle("active", state.editorMode === "diff");
  $("#codePane").classList.toggle("hidden", state.editorMode !== "file");
  $("#diffView").classList.toggle("hidden", state.editorMode !== "diff");
}

function rememberTab(path) {
  if (!path) return;
  if (!state.openTabs.includes(path)) state.openTabs.push(path);
  const tabs = $("#editorTabs");
  tabs.replaceChildren();
  for (const tabPath of state.openTabs) {
    const button = el("button", `editor-tab${tabPath === path ? " active" : ""}`, tabPath);
    button.type = "button";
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

function showTab(name) {
  showRail("tools");
  document.querySelectorAll(".tabs button").forEach((button) => button.classList.toggle("active", button.dataset.tab === name));
  document.querySelectorAll(".tab-body").forEach((panel) => panel.classList.toggle("hidden", panel.dataset.panel !== name));
}

function showRail(name) {
  document.body.classList.remove("explorer-collapsed");
  $("#toggleExplorer").setAttribute("aria-pressed", "false");
  $("#toggleExplorer").textContent = "Hide side";
  document.querySelectorAll(".activity button[data-rail]").forEach((button) => button.classList.toggle("active", button.dataset.rail === name));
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

function setAbortEnabled(enabled) {
  $("#abortBtn").disabled = !enabled;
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
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => node.classList.add("hidden"), 4000);
}

async function req(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", authorization: `Bearer ${state.token}`, ...(options.headers || {}) },
  });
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
  if (!response.ok) throw new Error(data?.error?.message || `request failed (${response.status})`);
  return data;
}

function setStatus(status, label) {
  const node = $("#engineStatus");
  node.className = `status ${status}`;
  node.textContent = label || status;
}

async function refreshSessions() {
  state.sessions = await req("/v1/sessions");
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
    button.onclick = () => openSession(session.id);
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
  const modelSelect = $("#modelSelect");
  const routes = new Set([state.settings.model, ...state.models.map((model) => model.route)]);
  modelSelect.replaceChildren();
  for (const route of [...routes].filter(Boolean).sort()) {
    const option = el("option", null, route);
    option.value = route;
    modelSelect.append(option);
  }
  modelSelect.value = state.settings.model;
  $("#modeSelect").value = state.settings.mode;
}

async function refreshModels() {
  const list = $("#modelsList");
  try {
    state.models = await req("/v1/models");
  } catch (err) {
    setEmptyState(list, err.message);
    throw err;
  }
  list.replaceChildren();
  if (state.models.length === 0) list.append(el("p", "empty-state muted", "No models yet. Add a provider, then sync."));
  for (const model of state.models) {
    const card = el("div", "card");
    const head = el("div", "head");
    head.append(el("span", "mono", model.route));
    const badges = el("span", "row");
    if (model.free) badges.append(el("span", "badge free", "free"));
    if (model.classification === "local") badges.append(el("span", "badge local", "local"));
    if (model.classification === "unclassified") badges.append(el("span", "badge warn", "unclassified"));
    head.append(badges);
    card.append(head);
    card.append(
      el(
        "div",
        "mono",
        `in ${model.priceIn ?? "?"} / out ${model.priceOut ?? "?"} per token · verified ${model.verifiedAt ? new Date(model.verifiedAt).toLocaleString() : "never"}`,
      ),
    );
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
  input.value = "";
  saveBtn.dataset.busy = "1";
  saveBtn.disabled = true;
  try {
    const result = await req(`/v1/providers/${encodeURIComponent(entry.kind)}/key`, {
      method: "PUT",
      body: JSON.stringify({ apiKey }),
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
    link.rel = "noopener";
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
    const data = await req(`/v1/files?${query}`);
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

function renderDiffLines(before, after) {
  const left = String(before ?? "").split("\n");
  const right = String(after ?? "").split("\n");
  const max = Math.max(left.length, right.length);
  const beforePane = $("#diffBefore");
  const afterPane = $("#diffAfter");
  beforePane.replaceChildren();
  afterPane.replaceChildren();
  for (let i = 0; i < max; i += 1) {
    const a = left[i];
    const b = right[i];
    const leftLine = el("span", `diff-line${a !== b ? " del" : ""}`, a ?? "");
    const rightLine = el("span", `diff-line${a !== b ? " add" : ""}`, b ?? "");
    beforePane.append(leftLine, document.createTextNode("\n"));
    afterPane.append(rightLine, document.createTextNode("\n"));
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

async function refreshApprovals() {
  const list = $("#approvalsList");
  try {
    state.approvals = await req("/v1/approvals?status=pending");
  } catch (err) {
    setEmptyState(list, err.message);
    throw err;
  }
  list.replaceChildren();
  const banner = $("#approvalBanner");
  if (state.approvals.length === 0) {
    list.append(el("p", "empty-state muted", "No pending approvals."));
    banner.classList.add("hidden");
    return;
  }
  banner.textContent = `${state.approvals.length} tool approval(s) waiting.`;
  banner.classList.remove("hidden");
  for (const approval of state.approvals) {
    const card = el("div", "card");
    const request = approval.request || {};
    const tool = request.tool || request.name || "tool";
    const target = request.path || request.command || "";
    card.append(el("div", null, `${tool} · ${target}`));
    card.append(el("div", "mono", request.reason || "approval required"));
    const actions = el("div", "approval-actions");
    for (const [label, approved] of [["Approve", true], ["Deny", false]]) {
      const button = el("button", "small", label);
      button.type = "button";
      button.onclick = async () => {
        try {
          await req(`/v1/approvals/${approval.id}/decide`, { method: "POST", body: JSON.stringify({ approved }) });
          await refreshApprovals();
        } catch (err) {
          toast(err.message, true);
        }
      };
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

function appendMessage(role, text) {
  const messages = $("#messages");
  clearEmptyState(messages);
  const wrap = el("div", `message ${role}`);
  wrap.append(el("div", "role", role));
  wrap.append(el("div", "body", text));
  messages.append(wrap);
  messages.scrollTop = messages.scrollHeight;
  return wrap.querySelector(".body");
}

function appendToolCard(name, output, ok) {
  const messages = $("#messages");
  clearEmptyState(messages);
  const card = el("div", `tool-card ${ok ? "ok" : "fail"}`);
  card.textContent = `${ok ? "ok" : "fail"} ${name}\n${output || ""}`;
  messages.append(card);
  messages.scrollTop = messages.scrollHeight;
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

function updateContextMeter() {
  const meter = $("#contextMeter");
  if (state.contextPct !== null) {
    meter.textContent = `ctx ${Math.round(state.contextPct)}%`;
    meter.classList.toggle("warning", state.contextPct >= 85);
  } else {
    meter.textContent = "ctx n/a";
    meter.classList.remove("warning");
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
  resetCodePane();
  let lastCode = null;
  for (const event of events) {
    const payload = event.payload || {};
    if (event.type === "message.user") {
      appendMessage("user", payload.text || "");
    } else if (event.type === "message.assistant.final") {
      if (payload.content) appendMessage("assistant", payload.content);
    } else if (event.type === "tool.finished") {
      appendToolCard(payload.name || "tool", payload.output || "", payload.ok);
      if (CODE_PANE_TOOLS.has(payload.name)) lastCode = payload;
    } else if (event.type === "agent.settled" && payload.error) {
      appendMessage("assistant", `Run failed: ${payload.error}`);
    } else if (event.type === "hook.ran") {
      const status = payload.blocked ? `blocked: ${payload.reason || ""}` : "ran";
      appendMessage("assistant", `hook ${payload.event}: ${status}`);
    } else if (event.type === "context.compacted") {
      appendMessage("assistant", `context compacted: ${payload.before || 0}→${payload.after || 0} tokens`);
    } else if (event.type === "session.rewound") {
      appendMessage("assistant", `rewound to checkpoint`);
    } else if (event.type === "session.forked") {
      appendMessage("assistant", `forked from session ${payload.fromSessionId || "..."}`);
    } else if (event.type === "plan.proposed") {
      const wrap = el("div", "message assistant");
      wrap.append(el("div", "role", "plan"));
      const body = el("div", "body");
      body.textContent = JSON.stringify(payload.plan || {}, null, 2);
      wrap.append(body);
      $("#messages").append(wrap);
    } else if (event.type === "mode.changed") {
      appendMessage("assistant", `mode: ${payload.mode || "?"}`);
    }
  }
  if (lastCode) showCodePane(lastCode.name, lastCode.output || "", lastCode.ok);
  if (!$("#messages").childNodes.length) {
    $("#messages").append(el("p", "empty-state muted", "No messages yet."));
  }
}

async function openSession(id) {
  const data = await req(`/v1/sessions/${id}/transcript`);
  state.current = data.session;
  $("#sessionTitle").textContent = data.session.title || "Session";
  renderTranscript(data.events || []);
  await refreshSessions();
  void refreshChanges().catch(() => undefined);
  
  // Project of this session: root for /commands and /init, id for trust.
  state.projectId = data.session.projectId || "";
  state.projectRoot = "";
  if (state.projectId) {
    try {
      const projects = await req("/v1/projects");
      setProjectRoot((projects.find((p) => p.id === state.projectId) || {}).rootPath || "");
      state.filePath = "";
      void refreshFiles();
      const trust = await req(`/v1/projects/${state.projectId}/trust`);
      $("#trustToggle").checked = Boolean(trust.trusted);
      $("#trustLabel").classList.remove("hidden");
    } catch {
      $("#trustLabel").classList.add("hidden");
    }
  } else {
    $("#trustLabel").classList.add("hidden");
  }

  void loadCommands();

  // Enable session-specific actions
  $("#forkBtn").disabled = false;
  $("#compactBtn").disabled = false;
  $("#rewindBtn").disabled = false;
  setAbortEnabled($("#engineStatus").classList.contains("running"));
  
  // Load todos
  try {
    state.todos = await req(`/v1/sessions/${id}/todos`);
    renderTodos();
    $("#todoPanel").classList.toggle("hidden", !state.todos.length);
  } catch {
    state.todos = [];
    $("#todoPanel").classList.add("hidden");
  }
  
  setStatus("idle", "idle");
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
  if (!state.current) await newSession();
  setStatus("running", "running");
  $("#sendBtn").disabled = true;
  setAbortEnabled(true);
  try {
    await req(`/v1/sessions/${state.current.id}/messages`, { method: "POST", body: JSON.stringify({ text }) });
  } catch (err) {
    setStatus("error", "error");
    setAbortEnabled(false);
    toast(err.message, true);
  } finally {
    $("#sendBtn").disabled = false;
  }
}

function handleEvent(event) {
  const payload = event.payload || {};
  const forCurrent = !event.sessionId || !state.current || event.sessionId === state.current.id;

  if (event.type === "session.created") {
    void refreshSessions();
    return;
  }
  
  if (event.type === "context.usage") {
    state.contextPct = payload.pct;
    updateContextMeter();
    return;
  }
  
  if (event.type === "todo.updated") {
    state.todos = payload.todos || [];
    renderTodos();
    $("#todoPanel").classList.toggle("hidden", !state.todos.length);
    return;
  }
  
  if (event.type === "mode.changed") {
    if (forCurrent) {
      $("#modeSelect").value = payload.mode || "default";
      appendMessage("assistant", `mode: ${payload.mode || "?"}`);
    }
    return;
  }
  
  if (!forCurrent) return;

  if (event.type === "message.user") {
    appendMessage("user", payload.text || "");
    return;
  }
  if (event.type === "message.assistant.delta") {
    const messages = $("#messages");
    if (!state.live) {
      clearEmptyState(messages);
      const wrap = el("div", "message assistant");
      wrap.append(el("div", "role", "assistant"));
      const body = el("div", "body", "");
      wrap.append(body);
      messages.append(wrap);
      state.live = body;
    }
    state.live.textContent += payload.text || "";
    messages.scrollTop = messages.scrollHeight;
    return;
  }
  if (event.type === "message.assistant.final") {
    if (state.live) {
      state.live.textContent = payload.content || state.live.textContent;
      state.live = null;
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
  if (event.type === "context.compacted") {
    appendMessage("assistant", `context compacted: ${payload.before || 0}→${payload.after || 0} tokens`);
    return;
  }
  if (event.type === "session.rewound") {
    appendMessage("assistant", `rewound to checkpoint`);
    return;
  }
  if (event.type === "session.forked") {
    appendMessage("assistant", `forked from session ${payload.fromSessionId || "..."}`);
    return;
  }
  if (event.type === "plan.proposed") {
    const messages = $("#messages");
    clearEmptyState(messages);
    const wrap = el("div", "message assistant");
    wrap.append(el("div", "role", "plan"));
    const body = el("div", "body");
    body.textContent = JSON.stringify(payload.plan || {}, null, 2);
    wrap.append(body);
    messages.append(wrap);
    messages.scrollTop = messages.scrollHeight;
    return;
  }
  if (event.type === "approval.requested") {
    void refreshApprovals();
    return;
  }
  if (event.type === "approval.decided") {
    void refreshApprovals();
    return;
  }
  if (event.type === "usage.recorded") {
    void refreshUsage();
    return;
  }
  if (event.type === "agent.settled") {
    setStatus(payload.ok ? "idle" : "error", payload.ok ? "idle" : "error");
    state.live = null;
    setAbortEnabled(false);
    if (payload.error) appendMessage("assistant", `Run failed: ${payload.error}`);
    void refreshSessions();
    void refreshUsage().catch(() => undefined);
    void refreshChanges().catch(() => undefined);
  }
}

function subscribe() {
  if (state.source) state.source.close();
  state.source = new EventSource(`/v1/events?token=${encodeURIComponent(state.token)}`);
  state.source.onmessage = (message) => {
    try {
      handleEvent(JSON.parse(message.data));
    } catch {
      // ignore malformed event
    }
  };
  state.source.onerror = () => setStatus("error", "reconnecting");
}

async function init() {
  $("#tokenGate").classList.add("hidden");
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
    if (err.message !== "unauthorized") {
      toast(err.message, true);
      setEmptyState($("#sessionList"), err.message);
    }
    return;
  }
  subscribe();
  const savedRoot = sessionStorage.getItem("infaix_project") || "";
  if (savedRoot) setProjectRoot(savedRoot);
  if (state.sessions.length > 0) await openSession(state.sessions[0].id);
  else await newSession();
  if (state.projectRoot) await refreshFiles();
  setStatus("idle", "idle");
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
  applyTheme(localStorage.getItem("infaix_theme") || "hermes");
  $("#themeSelect").onchange = (event) => applyTheme(event.target.value);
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
  for (const tab of document.querySelectorAll(".activity button[data-rail]")) {
    tab.onclick = () => showRail(tab.dataset.rail);
  }

  $("#composer").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("#input");
    const text = input.value;
    input.value = "";
    void send(text);
  });

  $("#input").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (state.paletteOpen) {
        const active = $("#commandList .command-item.active");
        if (active) {
          void selectCommand(active.dataset.name, state.commands);
        }
      } else {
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
      state.paletteOpen = false;
      state.mentionOpen = false;
      $("#commandPalette").classList.add("hidden");
      $("#mentionPalette").classList.add("hidden");
      $("#todoPanel").classList.add("hidden");
      $("#rewindPanel").classList.add("hidden");
    }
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

  $("#modelSelect").addEventListener("change", async (event) => {
    try {
      await req("/v1/settings", { method: "PUT", body: JSON.stringify({ model: event.target.value }) });
      state.settings.model = event.target.value;
      toast(`model: ${event.target.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  });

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
  };
  document.getElementById("rewindPanel").querySelector(".close-btn").onclick = () => {
    $("#rewindPanel").classList.add("hidden");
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

  $("#abortBtn").onclick = async () => {
    if (!state.current) return;
    try {
      await req(`/v1/sessions/${state.current.id}/abort`, { method: "POST" });
      toast("abort requested");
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

  for (const tab of document.querySelectorAll(".tabs button")) {
    tab.onclick = () => showTab(tab.dataset.tab);
  }

  $("#approvalBanner").onclick = () => showTab("approvals");
}

state.token = tokenFromUrl();
applyTheme(localStorage.getItem("infaix_theme") || "hermes");
wire();
if (state.token) void init();
else showTokenGate();
