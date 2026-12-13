const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { buildSync } = require("esbuild");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-chat-recovery-"));
fs.mkdirSync(path.join(dir, "node_modules/vscode"), { recursive: true });
fs.writeFileSync(path.join(dir, "node_modules/vscode/index.js"), "module.exports = {workspace:{},window:{},commands:{},env:{}};");
function load(name) {
  const out = path.join(dir, `${name}.cjs`);
  buildSync({ entryPoints: [path.join(__dirname, `../src/${name}.ts`)], outfile: out,
    bundle: true, platform: "node", format: "cjs", external: ["vscode"], logLevel: "silent" });
  return require(out);
}
const { GatewayClient, SidecarHttpError, isChatNotFoundError } = load("gatewayClient");
const { ClawAgentsWebviewProvider } = load("webviewProvider");
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test("HTTP errors carry status and exact chat ownership without parsing message strings", async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(404, { "Content-Type": "application/json" });
    response.end('{"error":"not found"}');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const gateway = new GatewayClient(() => ({ port: server.address().port, token: "test" }));
    await assert.rejects(gateway.patchChat("chat_saved", { model_route: { provider: "openai", model: "gpt-6.1-sol" } }), error => {
      assert.equal(error.statusCode, 404);
      assert.equal(error.pathName, "/chats/chat_saved");
      assert(isChatNotFoundError(error, "chat_saved"));
      assert(!isChatNotFoundError(error, "chat_other"));
      assert(isChatNotFoundError(new SidecarHttpError("GET", "/chats/chat_saved/meta", 404, ""), "chat_saved"));
      assert(!isChatNotFoundError(new SidecarHttpError("GET", "/chats/chat_saved/files", 404, ""), "chat_saved"));
      assert(!isChatNotFoundError(new Error(error.message), "chat_saved"));
      return true;
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

function fixture(error) {
  const posted = [], calls = [];
  const provider = Object.create(ClawAgentsWebviewProvider.prototype);
  Object.assign(provider, {
    // Assigning chatId re-syncs the attachment chips, so these come first.
    postImagesPending: () => {}, postFilesPending: () => {},
    attachments: { adopt: () => {}, discard: () => {}, isEmpty: () => true },
    chatId: "chat_saved", drafts: { chat_saved: "unsent draft" }, modelRoutes: new Map(),
    humanTiming: { pauseReading: () => {}, endInput: () => {}, refreshFile: () => {} },
    runs: { isActive: () => false }, chatRouteSaveChain: Promise.resolve(),
    sidecar: { ensureStarted: async () => {}, output: { appendLine: () => {} } },
    gateway: {
      getChat: async () => { calls.push("getChat"); if (error) throw error; return { id: "chat_saved" }; },
      patchChat: async () => { throw error; }, getPinnedContext: async () => ({ text: "" }),
    },
    post: message => posted.push(message),
    persistLocal: async state => calls.push(["persist", state]),
    refreshChats: async () => {}, refreshJobs: async () => {},
    postChatRestore: async id => calls.push(["restore", id]),
    pushReady: async () => calls.push(["ready", provider.chatId]),
  });
  return { provider, posted, calls };
}
const missing = () => new SidecarHttpError("GET", "/chats/chat_saved?tail=400", 404, '{"error":"not found"}');

test("startup clears a truly missing pointer before ready and preserves its unsent draft", async () => {
  const { provider, posted, calls } = fixture(missing());
  await provider.bootstrapAfterReady();
  assert.equal(provider.chatId, undefined);
  assert.deepEqual(calls.find(Array.isArray)?.[0], "persist");
  assert(calls.indexOf("getChat") < calls.findIndex(call => Array.isArray(call) && call[0] === "ready"));
  assert(posted.some(message => message.type === "restore" && message.chatId === null && message.draft === "unsent draft"));
  assert.equal(provider.persistState().draft, "unsent draft");
});

test("transport and server failures retain the selected conversation and draft", async () => {
  for (const error of [new Error("ECONNREFUSED"), new SidecarHttpError("GET", "/chats/chat_saved", 500, "failure")]) {
    const { provider, posted } = fixture(error);
    await provider.bootstrapAfterReady();
    assert.equal(provider.chatId, "chat_saved");
    assert(!posted.some(message => message.type === "restore" && message.chatId === null));
  }
});

test("an old 404 arriving after navigation cannot clear the new selection", async () => {
  const { provider } = fixture(missing());
  provider.gateway.getChat = async () => { provider.chatId = "chat_new"; throw missing(); };
  await provider.bootstrapAfterReady();
  assert.equal(provider.chatId, "chat_new");
});

test("a missing model-route target recovers the selection without recreating a deleted chat", async () => {
  const { provider, posted } = fixture(missing());
  provider.gateway.patchChat = async () => { throw new SidecarHttpError("PATCH", "/chats/chat_saved", 404, "not found"); };
  provider.gateway.createChat = async () => assert.fail("deleted chat must not be recreated");
  await provider.handleMessage({ type: "set_chat_model_route", chatId: "chat_saved", modelRoute: { provider: "openai", model: "gpt-6.1-sol" } });
  assert.equal(provider.chatId, undefined);
  assert(!posted.some(message => message.type === "error" && /PATCH.*HTTP 404/.test(message.message)));
});


test("a recovered unassigned draft transfers into the next conversation", async () => {
  const { provider, posted } = fixture(missing());
  await provider.restoreCurrentChat();
  provider.gateway.createChat = async () => ({ id: "chat_new" });
  await provider.createOrReuseEmptyChat();
  assert.equal(provider.chatId, "chat_new");
  assert.equal(provider.persistState().draft, "unsent draft");
  assert.equal(provider.drafts[""], undefined);
  assert(posted.some(message => message.type === "restore" && message.chatId === "chat_new" && message.draft === "unsent draft"));
});

test("superseded chat searches cannot overwrite newer results after startup or fetch", async () => {
  for (const delay of ["startup", "fetch"]) {
    const p = Object.create(ClawAgentsWebviewProvider.prototype);
    const posted = [];
    const gate = Promise.withResolvers();
    let first = true;
    p.sidecar = { ensureStarted: async () => {
      if (first && delay === "startup") { first = false; await gate.promise; }
    }};
    p.gateway = { listChats: async (q) => {
      if (q === "old" && delay === "fetch") await gate.promise;
      return [{ id: q }];
    }};
    p.runs = { isActive: () => false };
    p.modelRoutes = new Map();
    p.post = msg => posted.push(msg);
    const old = p.handleMessage({ type: "search_chats", query: "old" });
    await new Promise(resolve => setImmediate(resolve));
    await p.handleMessage({ type: "search_chats", query: "new" });
    gate.resolve();
    await old;
    assert.deepEqual(posted.map(msg => msg.chats[0].id), ["new"]);
  }
});

for (const scenario of ["switch", "wrong response", "repeat"]) {
  test("Regenerate retains ownership during preview: " + scenario, async () => {
    const { provider, calls } = fixture();
    const route = { provider: "openai", model: "gpt-6.3-astra", fast_mode: true };
    provider.modelRoutes.set("chat_saved", route);
    provider.runs.isCancelling = () => false;
    provider.currentTurnSettings = () => ({ mode: "ask" });
    let resume;
    provider.gateway.regenerate = id => {
      calls.push(id);
      return new Promise(resolve => { resume = resolve; });
    };
    provider.runTask = async (...args) => calls.push(args);
    const click = { type: "regenerate", chatId: "chat_saved" };
    const first = provider.handleMessage(click);
    await provider.handleMessage(click);
    if (scenario === "switch") provider.chatId = "chat_other";
    provider.modelRoutes.delete("chat_saved");
    resume({ ok: true, chat_id: scenario === "wrong response" ? "chat_other" : "chat_saved",
      task: "original", revision: "rev" });
    await first;
    if (scenario === "switch") await provider.handleMessage(click);
    assert.deepEqual(calls, scenario === "repeat" ? ["chat_saved",
      ["original", false, "chat_saved", undefined, { mode: "ask" }, route, 0,
       { images: [], files: [] }, "rev"]] : ["chat_saved"]);
    assert.equal(provider.pendingRetries.size, 0);
  });
}

test("Regenerate cannot become a queued plain prompt when a regular send wins", async () => {
  const { provider } = fixture();
  provider.runs.isActive = () => true;
  provider.runs.enqueue = () => assert.fail("retry was queued");
  await provider.runTask("task", false, "chat_saved", undefined, {mode: "ask"},
    undefined, 0, { images: [], files: [] }, "rev");
});

for (const action of ["switch", "return", "double", "jump", "error"]) {
  test("older page ownership and recovery: " + action, async () => {
    const { provider, posted } = fixture();
    provider.eventsOffset = 401;
    provider.eventsHasMore = true;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let reads = 0;
    provider.gateway.getChat = async (id, opts) => {
      if (opts.around != null) return { events_offset: 25, events_has_more: true, events: [] };
      reads++;
      await gate;
      if (action === "error" && reads === 1) throw new Error("offline");
      return { events_offset: 1, events_has_more: true,
        events: Array.from({ length: 400 }, () => ({ kind: "user", text: "history" })) };
    };
    const click = { type: "load_older_chat", chatId: provider.chatId, before: 401,
      pageGeneration: provider.pageGeneration };
    const first = provider.handleMessage(click);
    if (action === "double") await provider.handleMessage(click);
    if (action === "switch" || action === "return") {
      provider.chatId = "other";
      if (action === "return") provider.chatId = "chat_saved";
      provider.eventsOffset = action === "return" ? 401 : 20;
      provider.eventsHasMore = true;
    }
    if (action === "jump") await provider.handleMessage({ type: "jump_to_query", eventIndex: 35 });
    release();
    await first;
    if (action === "error" || action === "return" || action === "double") await provider.handleMessage(click);
    const pages = posted.filter(m => m.type === "prepend_items");
    assert.equal(reads, action === "error" ? 2 : 1);
    if (action === "double" || action === "error") {
      assert.equal(pages.length, 1);
      assert.equal(pages[0].chatId, "chat_saved");
      assert.equal(pages[0].before, 401);
      assert.equal(provider.eventsOffset, 1);
    } else {
      assert.equal(pages.length, 0);
      assert.equal(provider.eventsOffset, { switch: 20, return: 401, jump: 25 }[action]);
    }
  });
}

test("detached runs poll metadata, refresh changed visible logs and restore on completion", async () => {
  const { provider, calls } = fixture();
  provider.detachedChatPollers = new Set();
  provider.detachedPollTimers = new Map();
  provider.applyPendingSidecarSettings = async () => {};
  provider.drainQueueIfIdle = () => calls.push("drain");
  let running = true, revision = "one", polls = 0;
  provider.gateway.getChatMeta = async () => {
    polls++;
    return { running, events_revision: revision };
  };
  provider.gateway.getChat = async () => {
    calls.push("page");
    return { running, events_total: 400 };
  };
  const timers = [];
  const original = global.setTimeout;
  global.setTimeout = fn => timers.push(fn);
  async function tick() {
    timers.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  try {
    provider.chatId = "background";
    provider.watchDetachedChatRun("chat_saved");
    await tick();
    assert.deepEqual(calls, []);
    provider.chatId = "chat_saved";
    await tick();
    await tick();
    assert.equal(calls.filter(v => v === "page").length, 1);
    revision = "two";
    await tick();
    running = false;
    await tick();
    assert.equal(polls, 5);
    assert.equal(calls.filter(v => v === "page").length, 3);
    assert.equal(calls.at(-1), "drain");
    assert.equal(timers.length, 0);
  } finally {
    global.setTimeout = original;
  }
});
