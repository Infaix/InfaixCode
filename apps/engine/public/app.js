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
};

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
  for (const session of state.sessions) {
    const button = el("button", `session-item${state.current?.id === session.id ? " active" : ""}`);
    button.append(el("span", "title", session.title || "Untitled"));
    button.append(el("span", "meta", `${session.status} · ${new Date(session.updatedAt).toLocaleTimeString()}`));
    button.onclick = () => openSession(session.id);
    list.append(button);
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
  state.models = await req("/v1/models");
  const list = $("#modelsList");
  list.replaceChildren();
  if (state.models.length === 0) list.append(el("div", "muted", "No models yet. Add a provider, then sync."));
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

async function refreshProviders() {
  state.providers = await req("/v1/providers");
  const list = $("#providersList");
  list.replaceChildren();
  for (const provider of state.providers) {
    const card = el("div", "card");
    const head = el("div", "head");
    head.append(el("span", null, `${provider.name} (${provider.kind})`));
    const right = el("span", "row");
    if (provider.hasKey) right.append(el("span", "badge", "key"));
    const remove = el("button", "small ghost", "Remove");
    remove.onclick = async () => {
      if (!confirm(`Remove provider ${provider.name}?`)) return;
      try {
        await req(`/v1/providers/${provider.id}`, { method: "DELETE" });
        await refreshProviders();
        await refreshModels();
      } catch (err) {
        toast(err.message, true);
      }
    };
    right.append(remove);
    head.append(right);
    card.append(head);
    card.append(el("div", "mono", provider.baseUrl || "(no base URL)"));
    list.append(card);
  }
}

async function refreshApprovals() {
  state.approvals = await req("/v1/approvals?status=pending");
  const list = $("#approvalsList");
  list.replaceChildren();
  const banner = $("#approvalBanner");
  if (state.approvals.length === 0) {
    list.append(el("div", "muted", "No pending approvals."));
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

async function refreshUsage() {
  state.usage = await req("/v1/usage");
  const list = $("#usageList");
  list.replaceChildren();
  const totalCost = state.usage.reduce((sum, row) => sum + Number(row.cost_usd ?? 0), 0);
  const tokens = state.usage.reduce((sum, row) => sum + Number(row.input_tokens ?? 0) + Number(row.output_tokens ?? 0), 0);
  $("#usageSummary").textContent = `${state.usage.length} requests · ${tokens} tokens · $${totalCost.toFixed(4)}`;
  if (state.usage.length === 0) {
    list.append(el("div", "muted", "No usage recorded yet."));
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
  const wrap = el("div", `message ${role}`);
  wrap.append(el("div", "role", role));
  wrap.append(el("div", "body", text));
  $("#messages").append(wrap);
  $("#messages").scrollTop = $("#messages").scrollHeight;
  return wrap.querySelector(".body");
}

function appendToolCard(name, output, ok) {
  const card = el("div", `tool-card ${ok ? "ok" : "fail"}`);
  card.textContent = `${ok ? "✓" : "✗"} ${name}\n${output || ""}`;
  $("#messages").append(card);
  $("#messages").scrollTop = $("#messages").scrollHeight;
}

function renderTranscript(events) {
  $("#messages").replaceChildren();
  state.live = null;
  for (const event of events) {
    const payload = event.payload || {};
    if (event.type === "message.user") {
      appendMessage("user", payload.text || "");
    } else if (event.type === "message.assistant.final") {
      if (payload.content) appendMessage("assistant", payload.content);
    } else if (event.type === "tool.finished") {
      appendToolCard(payload.name || "tool", payload.output || "", payload.ok);
    } else if (event.type === "agent.settled" && payload.error) {
      appendMessage("assistant", `Run failed: ${payload.error}`);
    }
  }
}

async function openSession(id) {
  const data = await req(`/v1/sessions/${id}/transcript`);
  state.current = data.session;
  $("#sessionTitle").textContent = data.session.title || "Session";
  renderTranscript(data.events || []);
  await refreshSessions();
  setStatus("idle", "idle");
}

async function newSession() {
  const session = await req("/v1/sessions", { method: "POST", body: JSON.stringify({}) });
  await refreshSessions();
  await openSession(session.id);
  $("#input").focus();
}

async function send(text) {
  if (!text.trim()) return;
  if (!state.current) await newSession();
  setStatus("running", "running");
  $("#sendBtn").disabled = true;
  try {
    await req(`/v1/sessions/${state.current.id}/messages`, { method: "POST", body: JSON.stringify({ text }) });
  } catch (err) {
    setStatus("error", "error");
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
  if (!forCurrent) return;

  if (event.type === "message.user") {
    appendMessage("user", payload.text || "");
    return;
  }
  if (event.type === "message.assistant.delta") {
    const messages = $("#messages");
    if (!state.live) {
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
    return;
  }
  if (event.type === "tool.denied") {
    appendToolCard(payload.name || "tool", `denied: ${payload.reason || ""}`, false);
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
    if (payload.error) appendMessage("assistant", `Run failed: ${payload.error}`);
    void refreshSessions();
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
  try {
    await refreshSessions();
    await refreshModels();
    await refreshSettings();
    await refreshProviders();
    await refreshApprovals();
    await refreshUsage();
  } catch (err) {
    if (err.message !== "unauthorized") toast(err.message, true);
    return;
  }
  subscribe();
  if (state.sessions.length > 0) await openSession(state.sessions[0].id);
  else await newSession();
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
      $("#composer").requestSubmit();
    }
  });

  $("#modelSelect").addEventListener("change", async (event) => {
    try {
      await req("/v1/settings", { method: "PUT", body: JSON.stringify({ model: event.target.value }) });
      state.settings.model = event.target.value;
      toast(`model → ${event.target.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $("#modeSelect").addEventListener("change", async (event) => {
    try {
      await req("/v1/settings", { method: "PUT", body: JSON.stringify({ mode: event.target.value }) });
      state.settings.mode = event.target.value;
      toast(`mode → ${event.target.value}`);
    } catch (err) {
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
      for (const check of result.checks) {
        const card = el("div", "card");
        card.append(el("div", null, `${check.ok ? "ok" : "fail"} · ${check.name}`));
        card.append(el("div", "mono", String(check.detail ?? "")));
        list.append(card);
      }
    } catch (err) {
      list.replaceChildren(el("div", "muted", err.message));
    }
  };

  for (const tab of document.querySelectorAll(".tabs button")) {
    tab.onclick = () => {
      document.querySelectorAll(".tabs button").forEach((button) => button.classList.toggle("active", button === tab));
      document.querySelectorAll(".tab-body").forEach((panel) => panel.classList.toggle("hidden", panel.dataset.panel !== tab.dataset.tab));
    };
  }
}

state.token = tokenFromUrl();
wire();
if (state.token) void init();
else showTokenGate();
