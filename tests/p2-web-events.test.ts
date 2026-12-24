// The browser app: switch lines stay in their own chat, events from startup are not lost, and Automatic shows the
// model order with who is resting.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = fs.readFileSync(path.join(root, "apps", "engine", "public", "app.js"), "utf8");

class FakeClassList {
  node: FakeNode;
  constructor(node: FakeNode) {
    this.node = node;
  }
  add(...names: string[]) {
    for (const name of names) this.node.classes.add(name);
  }
  remove(...names: string[]) {
    for (const name of names) this.node.classes.delete(name);
  }
  contains(name: string) {
    return this.node.classes.has(name);
  }
  toggle(name: string, force?: boolean) {
    const on = force === undefined ? !this.node.classes.has(name) : Boolean(force);
    if (on) this.node.classes.add(name);
    else this.node.classes.delete(name);
    return on;
  }
  get value() {
    return [...this.node.classes].join(" ");
  }
}

class FakeNode {
  nodeType: number;
  tagName: string;
  classes = new Set<string>();
  classList = new FakeClassList(this);
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  attrs = new Map<string, string>();
  data: Record<string, string> = {};
  style: Record<string, string> = {};
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  title = "";
  type = "";
  placeholder = "";
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  offsetHeight = 0;
  tabIndex = 0;
  isConnected = false;
  onclick: unknown = null;
  onchange: unknown = null;
  ownText = "";
  found = new Map<string, FakeNode>();

  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    this.nodeType = tag === "#text" ? 3 : 1;
  }
  get className() {
    return [...this.classes].join(" ");
  }
  set className(value: string) {
    this.classes = new Set(String(value || "").split(/\s+/).filter(Boolean));
  }
  get dataset() {
    return this.data;
  }
  get textContent(): string {
    if (this.nodeType === 3) return this.ownText;
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.ownText = value === null || value === undefined ? "" : String(value);
    this.children = [];
  }
  get childNodes() {
    return this.children;
  }
  get lastElementChild() {
    return this.children[this.children.length - 1] ?? null;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get lastChild() {
    return this.children[this.children.length - 1] ?? null;
  }
  append(...items: Array<FakeNode | string>) {
    for (const item of items) {
      if (item === null || item === undefined) continue;
      const node = typeof item === "string" ? textNode(item) : item;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.push(node);
    }
  }
  appendChild(node: FakeNode) {
    this.append(node);
    return node;
  }
  prepend(...items: Array<FakeNode | string>) {
    for (const item of items.reverse()) {
      const node = typeof item === "string" ? textNode(item) : item;
      if (node.parentNode) node.remove();
      node.parentNode = this;
      this.children.unshift(node);
    }
  }
  replaceChildren(...items: Array<FakeNode | string>) {
    for (const child of this.children) child.parentNode = null;
    this.children = [];
    this.ownText = "";
    this.append(...items);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    this.parentNode = null;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, String(value));
  }
  getAttribute(name: string) {
    return this.attrs.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attrs.delete(name);
  }
  addEventListener() {}
  removeEventListener() {}
  matches(selector: string) {
    return selector.split(",").some((part) => {
      const name = part.trim();
      if (name.startsWith(".")) return this.classes.has(name.slice(1));
      if (name.startsWith("#")) return this.attrs.get("id") === name.slice(1);
      return this.tagName === name.toUpperCase();
    });
  }
  querySelector(selector: string): FakeNode {
    for (const child of this.children) {
      if (child.matches(selector)) return child;
      const deep = child.querySelector(selector) as FakeNode | undefined;
      if (deep) return deep;
    }
    // Some wiring only sets a handler on a child that the test never clicks.
    let dummy = this.found.get(selector);
    if (!dummy) this.found.set(selector, (dummy = new FakeNode("button")));
    return dummy;
  }
  querySelectorAll() {
    return [] as FakeNode[];
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  closest() {
    return null;
  }
  contains() {
    return false;
  }
  focus() {}
  blur() {}
  click() {}
  requestSubmit() {}
  scrollIntoView() {}
  setPointerCapture() {}
}

function textNode(text: string) {
  const node = new FakeNode("#text");
  node.ownText = text;
  return node;
}

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

function sseChannel() {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    send(event: unknown) {
      const id = (event as { id?: string }).id ?? "01test";
      controller?.enqueue(encoder.encode(`id: ${id}\ndata: ${JSON.stringify(event)}\n\n`));
    },
    close() {
      try {
        controller?.close();
      } catch {
        // already closed
      }
    },
  };
}

type FetchImpl = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

function loadApp(fetchImpl: FetchImpl) {
  const elements = new Map<string, FakeNode>();
  const element = (selector: string) => {
    let node = elements.get(selector);
    if (!node) elements.set(selector, (node = new FakeNode("div")));
    return node;
  };
  const document = {
    documentElement: new FakeNode("html"),
    body: new FakeNode("body"),
    activeElement: null as FakeNode | null,
    querySelector: (selector: string) => element(selector),
    querySelectorAll: () => [] as FakeNode[],
    getElementById: (id: string) => element(`#${id}`),
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => textNode(text),
    addEventListener() {},
    removeEventListener() {},
  };
  const storage = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: unknown) => void data.set(key, String(value)),
      removeItem: (key: string) => void data.delete(key),
    };
  };
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = setTimeout(() => {
      timers.delete(id);
      fn(...args);
    }, ms);
    timers.add(id);
    return id;
  };
  const cancel = (id: ReturnType<typeof setTimeout>) => {
    timers.delete(id);
    clearTimeout(id);
  };
  const window = {
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    crypto: globalThis.crypto,
    confirm: () => true,
  };
  const sandbox: Record<string, unknown> = {
    document,
    window,
    location: { href: "http://127.0.0.1/app/", origin: "http://127.0.0.1", pathname: "/app/", search: "", hash: "" },
    history: { replaceState() {} },
    localStorage: storage(),
    sessionStorage: storage(),
    navigator: { clipboard: { writeText: async () => true } },
    fetch: fetchImpl,
    crypto: globalThis.crypto,
    URL,
    URLSearchParams,
    AbortController,
    TextDecoderStream,
    ReadableStream,
    TextEncoder,
    setTimeout: later,
    clearTimeout: cancel,
    requestAnimationFrame: (fn: (time: number) => void) => later(() => fn(Date.now())),
    cancelAnimationFrame: cancel,
    performance: { now: () => Date.now() },
    console,
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: "app.js" });
  return {
    context,
    element,
    run<T = unknown>(code: string): T {
      return vm.runInContext(code, context) as T;
    },
    close() {
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
  };
}

function period() {
  return { requests: 0, tokens: 0, costUsd: 0 };
}

async function waitFor(check: () => boolean, ms: number, message: string) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("a model switch shows only in the chat of its own session", () => {
  const app = loadApp(async () => jsonResponse({}));
  try {
    const messages = app.element("#messages");
    // No chat open yet: a switch in another session must not appear in the chat view.
    app.run(`state.current = null; renderTranscript([]);`);
    app.run(`handleEvent({ id: "e1", type: "model.switched", sessionId: "other", durable: true, payload: { text: "a rested. Going on with b." } });`);
    assert.equal(messages.textContent, "No messages yet.");

    // With the chat open, its own switch shows and another session's does not.
    app.run(`state.current = { id: "mine", title: "Mine" }; renderTranscript([]);`);
    app.run(`handleEvent({ id: "e2", type: "model.switched", sessionId: "other", durable: true, payload: { text: "other session switch" } });`);
    assert.equal(messages.textContent, "No messages yet.");
    app.run(`handleEvent({ id: "e3", type: "model.switched", sessionId: "mine", durable: true, payload: { text: "x/one rested. Going on with x/two." } });`);
    assert.equal(messages.textContent, "assistantx/one rested. Going on with x/two.");
  } finally {
    app.close();
  }
});

test("events that arrive during startup are handled, not lost", async () => {
  let channel: ReturnType<typeof sseChannel> | null = null;
  let streamOpen = false;
  let releaseSessions = () => {};
  const sessionsGate = new Promise<void>((resolve) => {
    releaseSessions = resolve;
  });
  const calls: string[] = [];
  const session = { id: "s1", title: "Chat", projectId: "", status: "idle", updatedAt: "2026-12-24T00:00:00.000Z" };
  const fetchImpl: FetchImpl = async (url, init = {}) => {
    calls.push(url);
    if (url === "/v1/events") {
      streamOpen = true;
      channel = sseChannel();
      init.signal?.addEventListener("abort", () => channel?.close());
      return new Response(channel.stream, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (url === "/v1/sessions" && (!init.method || init.method === "GET")) {
      await sessionsGate;
      return jsonResponse([session]);
    }
    if (url === "/v1/settings") return jsonResponse({ model: "echo/echo", mode: "default" });
    if (url === "/v1/usage/summary") return jsonResponse({ today: period(), week: period(), month: period(), all: period(), recent: [] });
    if (url === "/v1/sessions/s1/transcript") return jsonResponse({ session, events: [] });
    if (url === "/v1/sessions/s1/todos") return jsonResponse([]);
    if (url === "/v1/sessions/s1/changes") return jsonResponse({ files: [] });
    if (url === "/v1/keys") return jsonResponse({ folder: "keys", file: "keys/api-keys.env" });
    return jsonResponse([]);
  };
  const app = loadApp(fetchImpl);
  const running = app.run<Promise<void>>(`state.token = "secret"; init();`);
  try {
    // The sessions list is still on its way: the event stream must already be open.
    await waitFor(() => streamOpen, 500, "the app did not follow events before its first loads");
    channel!.send({ id: "01aaaa", type: "context.usage", sessionId: "s1", durable: false, payload: { used: 42, limit: 1000 } });
    await waitFor(
      () => app.run<boolean>(`state.contextBySession.s1 && state.contextBySession.s1.used === 42`),
      1000,
      "an event sent during startup was lost",
    );
    releaseSessions();
    await running;
    assert.equal(app.run(`state.current && state.current.id`), "s1");

    // With the chat open, the live stream shows its own switch and not one of another session.
    const messages = app.element("#messages");
    channel!.send({ id: "01bbbb", type: "model.switched", sessionId: "s2", durable: true, payload: { text: "other session switch" } });
    channel!.send({ id: "01cccc", type: "model.switched", sessionId: "s1", durable: true, payload: { text: "this chat switch" } });
    channel!.send({ id: "01dddd", type: "context.usage", sessionId: "s1", durable: false, payload: { used: 99, limit: 1000 } });
    await waitFor(
      () => app.run<boolean>(`state.contextBySession.s1 && state.contextBySession.s1.used === 99`),
      1000,
      "the events sent after startup were not handled",
    );
    assert.match(messages.textContent, /this chat switch/);
    assert.doesNotMatch(messages.textContent, /other session switch/);
    app.run(`state.source && state.source.abort()`);
  } finally {
    releaseSessions();
    app.run(`if (state.source) state.source.abort()`);
    channel?.close();
    await running.catch(() => undefined);
    app.close();
  }
});

function findAction(node: FakeNode, action: string): FakeNode | undefined {
  if (node.dataset.action === action) return node;
  for (const child of node.children) {
    const found = findAction(child, action);
    if (found) return found;
  }
  return undefined;
}

test("Automatic is first in the model list, and a resting model shows why", async () => {
  const saved: unknown[] = [];
  let order = [
    { model: "x/one" },
    { model: "x/two", why: "used_up", time: "14:30", until: "2026-12-24T03:30:00.000Z" },
  ];
  const fetchImpl: FetchImpl = async (url, init = {}) => {
    if (url === "/v1/settings" && init.method === "PUT") {
      saved.push(JSON.parse(init.body || "{}"));
      return jsonResponse({});
    }
    if (url === "/v1/settings") return jsonResponse({ model: "x/one", mode: "default", modelOrder: ["x/one", "x/two"] });
    if (url === "/v1/models") return jsonResponse([{ route: "x/one" }, { route: "x/two" }, { route: "x/three" }]);
    if (url === "/v1/models/order" && init.method === "PUT") {
      const routes = JSON.parse(init.body || "{}").order as string[];
      order = routes.map((model) => order.find((row) => row.model === model) ?? { model });
      return jsonResponse({ order });
    }
    if (url === "/v1/models/order") return jsonResponse({ order });
    return jsonResponse({});
  };
  const app = loadApp(fetchImpl);
  try {
    await app.run<Promise<void>>(`(async () => { state.models = await req("/v1/models"); await refreshSettings(); })()`);
    const select = app.element("#modelSelect");
    assert.deepEqual(select.children.map((option) => option.value), ["auto", "x/one", "x/two", "x/three"]);
    const labels = select.children.map((option) => option.textContent);
    assert.match(labels[0], /Automatic \(your order, 1 resting\)/);
    assert.match(labels[2], /resting until 14:30/);
    assert.equal(select.value, "x/one");

    await app.run<Promise<void>>(`selectModel("auto")`);
    assert.deepEqual(saved, [{ model: "auto" }]);
    assert.equal(app.run(`state.settings.model`), "auto");
    assert.equal(select.value, "auto");
  } finally {
    app.close();
  }
});

test("Automatic cannot be chosen while the order is empty", async () => {
  const saved: unknown[] = [];
  const fetchImpl: FetchImpl = async (url, init = {}) => {
    if (url === "/v1/settings" && init.method === "PUT") {
      saved.push(JSON.parse(init.body || "{}"));
      return jsonResponse({});
    }
    if (url === "/v1/settings") return jsonResponse({ model: "x/one", mode: "default", modelOrder: [] });
    if (url === "/v1/models") return jsonResponse([{ route: "x/one" }]);
    if (url === "/v1/models/order") return jsonResponse({ order: [] });
    return jsonResponse({});
  };
  const app = loadApp(fetchImpl);
  try {
    await app.run<Promise<void>>(`(async () => { state.models = await req("/v1/models"); await refreshSettings(); })()`);
    const automatic = app.element("#modelSelect").children[0];
    assert.equal(automatic.value, "auto");
    assert.equal(automatic.disabled, true);
    assert.match(automatic.textContent, /set up your order first/i);
    await app.run<Promise<void>>(`selectModel("auto")`);
    assert.deepEqual(saved, []);
    assert.equal(app.run(`state.settings.model`), "x/one");
    assert.match(app.element("#toast").textContent, /Set up your order first, in Settings, Models\./);
    assert.match(app.element("#orderList").textContent, /Nothing in it yet/);
  } finally {
    app.close();
  }
});

test("the order list shows resting models and can move, wake and remove them", async () => {
  let order = [
    { model: "x/one" },
    { model: "x/two", why: "used_up", time: "14:30", until: "2026-12-24T03:30:00.000Z" },
  ];
  const saved: string[][] = [];
  const wakes: Array<{ method: string; body: unknown }> = [];
  const fetchImpl: FetchImpl = async (url, init = {}) => {
    if (url === "/v1/models/order" && init.method === "PUT") {
      const routes = JSON.parse(init.body || "{}").order as string[];
      saved.push(routes);
      order = routes.map((model) => order.find((row) => row.model === model) ?? { model });
      return jsonResponse({ order });
    }
    if (url === "/v1/models/order/wake") {
      wakes.push({ method: init.method || "GET", body: init.body ? JSON.parse(init.body) : undefined });
      order = order.map((row) => ({ model: row.model }));
      return jsonResponse({ ok: true });
    }
    if (url === "/v1/models/order") return jsonResponse({ order });
    return jsonResponse({});
  };
  const app = loadApp(fetchImpl);
  try {
    await app.run<Promise<void>>(`state.settings = { model: "auto", mode: "default" }; refreshOrder()`);
    const list = app.element("#orderList");
    assert.equal(list.children.length, 2);
    assert.ok(list.children[0].textContent.includes("x/one"));
    assert.ok(list.children[1].textContent.includes("resting until 14:30"));
    assert.equal(findAction(list.children[0], "up")!.disabled, true);
    assert.equal(findAction(list.children[0], "down")!.disabled, false);
    assert.equal(app.element("#wakeOrder").classList.contains("hidden"), false);

    (findAction(list.children[0], "down")!.onclick as () => void)();
    await waitFor(() => saved.length === 1 && app.run(`state.order[0].model`) === "x/two", 500, "moving a model down did not save the order");
    assert.deepEqual(saved[0], ["x/two", "x/one"]);
    assert.ok(app.element("#orderList").children[0].textContent.includes("resting until 14:30"), "the resting state stays with its model");

    await (app.element("#wakeOrder").onclick as () => Promise<void>)();
    assert.deepEqual(wakes, [{ method: "POST", body: {} }]);
    assert.equal(app.element("#wakeOrder").classList.contains("hidden"), true);
    assert.match(app.element("#orderHint").textContent, /Every model in your order can be asked again\./);

    (findAction(app.element("#orderList").children[0], "remove")!.onclick as () => void)();
    await waitFor(() => saved.length === 2 && app.run(`state.order.length`) === 1, 500, "remove did not save the order");
    assert.deepEqual(saved[1], ["x/one"]);
    assert.equal(app.element("#orderList").children.length, 1);
    assert.equal(app.element("#orderHint").textContent.includes("Every model"), false);
  } finally {
    app.close();
  }
});

test("adding a model asks it to use a tool, and saves it only when it answers", async () => {
  let order = [{ model: "x/one" }];
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const fetchImpl: FetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url === "/v1/models") return jsonResponse([{ route: "x/one" }, { route: "x/two" }, { route: "x/three" }]);
    if (url === "/v1/models/order/try") {
      return jsonResponse(body.model === "x/two" ? { ok: true, detail: "two works" } : { ok: false, detail: "three reached its limit." });
    }
    if (url === "/v1/models/order" && method === "PUT") {
      order = (body.order as string[]).map((model) => order.find((row) => row.model === model) ?? { model });
      return jsonResponse({ order });
    }
    if (url === "/v1/models/order") return jsonResponse({ order });
    return jsonResponse({});
  };
  const app = loadApp(fetchImpl);
  try {
    await app.run<Promise<void>>(`(async () => { state.models = await req("/v1/models"); state.pickerProvider = "other"; await refreshOrder(); })()`);
    const cards = app.element("#modelsList");
    assert.equal(cards.children.length, 3);
    const first = findAction(cards.children[0], "add")!;
    assert.equal(first.disabled, true);
    assert.equal(first.textContent, "In your order");
    const second = findAction(cards.children[1], "add")!;
    assert.equal(second.textContent, "Add to order");

    (second.onclick as () => void)();
    await waitFor(() => app.run(`state.order.length`) === 2 && app.run(`state.orderTrying`) === "", 500, "the tested model was not added");
    assert.deepEqual(calls.find((call) => call.url === "/v1/models/order/try"), { url: "/v1/models/order/try", method: "POST", body: { model: "x/two" } });
    assert.deepEqual(calls.find((call) => call.url === "/v1/models/order" && call.method === "PUT"), {
      url: "/v1/models/order",
      method: "PUT",
      body: { order: ["x/one", "x/two"] },
    });
    assert.match(app.element("#orderHint").textContent, /^two works\. It is in your order now\.$/);
    assert.ok(app.element("#modelsList").children[1].textContent.includes("in your order"));

    const third = findAction(app.element("#modelsList").children[2], "add")!;
    (third.onclick as () => void)();
    await waitFor(
      () => app.run(`state.orderTrying`) === "" && calls.filter((call) => call.url === "/v1/models/order/try").length === 2,
      500,
      "the failed try did not finish",
    );
    assert.match(app.element("#orderHint").textContent, /^Not added\. three reached its limit\.$/);
    assert.equal(app.run(`state.order.length`), 2);
    assert.equal(calls.filter((call) => call.url === "/v1/models/order" && call.method === "PUT").length, 1);

    // A background refresh keeps the note; opening the Models tab clears it.
    await app.run<Promise<void>>(`refreshOrder()`);
    assert.match(app.element("#orderHint").textContent, /^Not added\./);
    app.run(`showTab("models")`);
    await waitFor(() => app.element("#orderHint").textContent === "", 500, "the try note stayed after opening the Models tab");

    // The order holds 12 models: a 13th is refused with the reason.
    app.run(`state.order = Array.from({ length: 12 }, (_, i) => ({ model: "x/m" + i })); renderModelCards();`);
    const full = findAction(app.element("#modelsList").children[1], "add")!;
    assert.equal(full.disabled, true);
    assert.match(full.title, /full \(12 models\)/);
    const sent = calls.length;
    await app.run<Promise<void>>(`addToOrder("x/two")`);
    assert.equal(calls.length, sent);
    assert.match(app.element("#toast").textContent, /Your order is full \(12 models\)/);
  } finally {
    app.close();
  }
});

test("a model switch refreshes the order and the resting label", async () => {
  let order = [{ model: "x/one" }, { model: "x/two" }];
  let gets = 0;
  const fetchImpl: FetchImpl = async (url) => {
    if (url === "/v1/settings") return jsonResponse({ model: "auto", mode: "default", modelOrder: ["x/one", "x/two"] });
    if (url === "/v1/models") return jsonResponse([{ route: "x/one" }, { route: "x/two" }]);
    if (url === "/v1/models/order") {
      gets += 1;
      return jsonResponse({ order });
    }
    return jsonResponse([]);
  };
  const app = loadApp(fetchImpl);
  try {
    await app.run<Promise<void>>(`(async () => { state.models = await req("/v1/models"); state.pickerProvider = "other"; await refreshSettings(); })()`);
    const before = gets;
    order = [{ model: "x/one", why: "used_up", time: "14:30" }, { model: "x/two" }];
    app.run(
      `state.current = { id: "mine" }; renderTranscript([]); handleEvent({ id: "e1", type: "model.switched", sessionId: "mine", durable: true, payload: { text: "one reached its limit. Going on with two." } });`,
    );
    await waitFor(() => gets === before + 1, 500, "the switch did not refresh the order");
    await waitFor(() => app.element("#modelSelect").children.some((option) => option.textContent.includes("resting until 14:30")), 500, "the resting model did not show in the model list");
    assert.match(app.element("#modelSelect").children[0].textContent, /1 resting/);
    assert.match(app.element("#messages").textContent, /Going on with two/);

    // The model cards show the resting state, and a fresh settings load updates them too.
    assert.ok(app.element("#modelsList").children[0].textContent.includes("resting until 14:30"));
    order = [{ model: "x/one" }];
    await app.run<Promise<void>>(`refreshSettings()`);
    assert.ok(app.element("#modelsList").children[0].textContent.includes("in your order"));
    assert.equal(findAction(app.element("#modelsList").children[1], "add")!.textContent, "Add to order");
  } finally {
    app.close();
  }
});

test("an all-resting refusal keeps the words and offers Try again now", async () => {
  const calls: Array<{ url: string; method: string; body: any }> = [];
  let refused = true;
  let order = [{ model: "x/one", why: "key_refused" }];
  const fetchImpl: FetchImpl = async (url, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url === "/v1/models/order") return jsonResponse({ order });
    if (url === "/v1/models/order/wake") {
      refused = false;
      order = [{ model: "x/one" }];
      return jsonResponse({ ok: true });
    }
    if (url === "/v1/sessions/s1/messages") {
      if (refused) {
        return jsonResponse(
          {
            error: {
              code: "CONFLICT",
              message: "No model in your order can be asked right now.\n- x/one is resting: check its key and plan",
              details: { resting: true },
            },
          },
          503,
        );
      }
      return jsonResponse({ ok: true });
    }
    return jsonResponse({});
  };
  const app = loadApp(fetchImpl);
  try {
    await app.run<Promise<void>>(
      `(async () => { state.settings = { model: "auto", mode: "default" }; state.current = { id: "s1", title: "Chat" }; renderTranscript([]); await refreshOrder(); })()`,
    );
    app.run(`$("#input").value = "hello";`);
    await app.run<Promise<void>>(`send("hello")`);
    assert.equal(app.element("#input").value, "hello", "the unsent words stay in the box");
    assert.equal(app.element("#composerError").classList.contains("hidden"), false);
    assert.match(
      app.element("#composerErrorText").textContent,
      /^Message not sent\. No model in your order can be asked right now\.\n- x\/one is resting: check its key and plan$/,
    );
    assert.equal(app.element("#retryOrder").classList.contains("hidden"), false);

    await (app.element("#retryOrder").onclick as () => Promise<void>)();
    assert.deepEqual(calls.find((call) => call.url === "/v1/models/order/wake"), { url: "/v1/models/order/wake", method: "POST", body: {} });
    await waitFor(
      () => calls.filter((call) => call.url === "/v1/sessions/s1/messages").length === 2 && app.element("#composerError").classList.contains("hidden"),
      500,
      "the kept words were not sent again after waking the order",
    );
    assert.equal(app.element("#retryOrder").classList.contains("hidden"), true);
  } finally {
    app.close();
  }
});
