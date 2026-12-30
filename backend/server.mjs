/**
 * Attention bar — local-only HTTP backend.
 *
 * API + SSE + the floating window's static UI are all served from 127.0.0.1.
 * No cloud, no external network, no account. Run directly:
 *   node backend/server.mjs
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createStore, StoreError } from "./store.mjs";

export const APP_ID = "attention-bar";
export const API_VERSION = 1;
export const DEFAULT_PORT = 47821;
export const VERSION = "1.0.0";
export const MAX_BODY_BYTES = 256 * 1024;

const BACKEND_DIR = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(BACKEND_DIR, "..");
export const DEFAULT_WIDGET_ROOT = path.join(PROJECT_ROOT, "app", "widget");
export const DEFAULT_DATA_DIR = process.env.ATTENTION_BAR_DATA_DIR
  ? path.resolve(process.env.ATTENTION_BAR_DATA_DIR)
  : path.join(PROJECT_ROOT, "data");

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload) + "\n";
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...(extraHeaders || {})
  });
  res.end(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code: code, message: message } });
}

function sendText(res, status, text, type) {
  res.writeHead(status, {
    "content-type": type || "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(text);
}

function isJsonContentType(value) {
  return typeof value === "string" && /^application\/(?:[\w.+-]+\+)?json\b/i.test(value.trim());
}

function hostnameOf(req) {
  const host = req.headers.host;
  if (typeof host !== "string" || !host) return "";
  if (host.startsWith("[")) return host.slice(0, host.indexOf("]") + 1).toLowerCase();
  return host.split(":")[0].toLowerCase();
}

function readJson(req) {
  return new Promise(function (resolve, reject) {
    const chunks = [];
    let size = 0;
    req.on("data", function (chunk) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "payload-too-large", "Request body is too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", function () {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new HttpError(400, "invalid-json", "Request body is not valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function readUndoGroup(req) {
  const raw = req.headers["x-attention-undo-group"];
  if (raw === undefined) return {};
  if (typeof raw !== "string" || !/^[A-Za-z0-9_.:-]{1,120}$/.test(raw)) {
    throw new HttpError(400, "invalid-input", "Invalid X-Attention-Undo-Group header.");
  }
  return { undoGroup: raw };
}

function buildDocs(origin) {
  return {
    name: "Attention bar (一线) local API",
    app: APP_ID,
    apiVersion: API_VERSION,
    version: VERSION,
    origin: origin,
    description: "受本机控制的任务注意力条。只读/写入同一个本地状态；UI 也在同一地址。",
    stateShape: {
      version: 1,
      revision: "integer, increases after every accepted mutation",
      activeId: "task id or null",
      tasks: [
        {
          id: "string",
          title: "string",
          module: "string",
          stoppedAt: "string (停在这里)",
          next: "string (下一步)",
          history: "optional array of {step, completedAt, previousStoppedAt, next, outcome}",
          done: "boolean",
          createdAt: "epoch ms",
          completedAt: "epoch ms (only when done)"
        }
      ]
    },
    endpoints: [
      { method: "GET", path: "/api/v1", description: "This directory." },
      { method: "GET", path: "/api/v1/health", description: "Health and process identity." },
      { method: "GET", path: "/api/v1/state", description: "Return {state}." },
      { method: "GET", path: "/api/v1/events", description: "Server-Sent Events: event: state, data: {state}; initial state sent on connect." },
      {
        method: "POST",
        path: "/api/v1/tasks",
        description: "Create a parked thread. Becomes current if activate=true or there is no current.",
        body: { title: "required, 1..120", next: "optional, <=500", module: "optional, <=60", stoppedAt: "optional, <=500", activate: "optional boolean" }
      },
      {
        method: "PATCH",
        path: "/api/v1/tasks/:id",
        description: "Edit fields on a task. done:true completes it; done:false reopens it.",
        body: { title: "optional", module: "optional", stoppedAt: "optional", next: "optional", done: "optional boolean" }
      },
      { method: "DELETE", path: "/api/v1/tasks/:id", description: "Delete a task." },
      { method: "GET", path: "/api/v1/tasks/:id/history", description: "Read completed steps, oldest first." },
      { method: "POST", path: "/api/v1/tasks/:id/advance", description: "Complete a step. Send exactly one of next (1..500), later:true or finish:true. Optional expectedRevision." },
      { method: "POST", path: "/api/v1/tasks/:id/undo", description: "Undo the most recent step, or only reopen with scope: 'completion'. Optional expectedRevision and restoreActive (only if idle)." },
      { method: "POST", path: "/api/v1/undo", description: "Undo the most recent state change (global LIFO snapshot stack; all mutations, including reset/clear). Optional expectedRevision. Returns {state, undone, remaining}." },
      { method: "PUT", path: "/api/v1/active", description: "Make a task current or park it.", body: { id: "task id or null" } },
      { method: "POST", path: "/api/v1/reset", description: "Restore the five demo threads." },
      { method: "POST", path: "/api/v1/clear", description: "Delete all threads." },
      { method: "POST", path: "/api/v1/shutdown", description: "Stop this local backend process gracefully." }
    ],
    rules: [
      "All mutating requests need Content-Type: application/json.",
      "Optional X-Attention-Undo-Group: <id> combines consecutive mutations into one undo step (used for one focused edit session or a multi-request drag).",
      "POST /api/v1/undo restores the state before the latest mutation; mutations are LIFO and undo itself is not undoable. The old /tasks/:id/undo is a targeted step-history undo.",
      "Success responses for mutations are {state, task?}; state.revision increases on each accepted mutation.",
      "Errors are {error:{code,message}} with an HTTP status.",
      "Listen only on 127.0.0.1; do not expose this port to a network.",
      "CLI equivalent: node cli/attention-bar.mjs <command>; see docs/agent-api.md."
    ],
    cli: "node cli/attention-bar.mjs list | add | edit | start | stop | advance | history | undo [id] | done | reopen | rm | state | reset | clear | backend"
  };
}

export function createApp(options) {
  const opts = options || {};
  const store = opts.store;
  if (!store) throw new Error("createApp requires a store");
  const widgetRoot = path.resolve(opts.widgetRoot || DEFAULT_WIDGET_ROOT);
  const sseClients = new Set();
  let shuttingDown = false;

  function broadcast(state) {
    const frame = "event: state\ndata: " + JSON.stringify({ state: state }) + "\n\n";
    for (const client of sseClients) {
      try { client.res.write(frame); } catch (error) { sseClients.delete(client); }
    }
  }

  function attachSse(req, res) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "connection": "keep-alive",
      "x-accel-buffering": "no"
    });
    res.write("retry: 1500\n\n");
    const client = { res: res, heartbeat: null };
    sseClients.add(client);
    try {
      res.write("event: state\ndata: " + JSON.stringify({ state: store.snapshot() }) + "\n\n");
    } catch (error) { /* connection closed already; cleanup below catches it. */ }
    client.heartbeat = setInterval(function () {
      try { res.write(": keep-alive\n\n"); } catch (error) { /* close event cleans up */ }
    }, 25000);
    if (typeof client.heartbeat.unref === "function") client.heartbeat.unref();
    res.on("close", function () {
      clearInterval(client.heartbeat);
      sseClients.delete(client);
    });
  }

  function serveStatic(req, res, pathname) {
    if (pathname.startsWith("/fonts/")) {
      const fontsRoot = path.resolve(widgetRoot, "fonts") + path.sep;
      const fontFile = path.resolve(widgetRoot, pathname.slice(1));
      const ext = path.extname(fontFile).toLowerCase();
      const mime = ext === ".woff2" ? "font/woff2" : ext === ".css" ? "text/css; charset=utf-8" : null;
      if (!fontFile.startsWith(fontsRoot) || !mime) {
        sendText(res, 404, "Not found.\n");
        return;
      }
      let fontBody;
      try {
        fontBody = fs.readFileSync(fontFile);
      } catch (error) {
        sendText(res, 404, "Not found.\n");
        return;
      }
      res.writeHead(200, {
        "content-type": mime,
        "content-length": fontBody.length,
        "cache-control": "public, max-age=31536000, immutable",
        "x-content-type-options": "nosniff"
      });
      res.end(fontBody);
      return;
    }
    const files = {
      "/": ["index.html", "text/html; charset=utf-8"],
      "/ui": ["index.html", "text/html; charset=utf-8"],
      "/ui/": ["index.html", "text/html; charset=utf-8"],
      "/widget.css": ["widget.css", "text/css; charset=utf-8"],
      "/widget.js": ["widget.js", "text/javascript; charset=utf-8"],
      "/favicon.ico": ["../assets/icon.png", "image/png"]
    };
    const entry = files[pathname];
    if (!entry) {
      sendText(res, 404, "Not found.\n");
      return;
    }
    let body;
    try {
      body = fs.readFileSync(path.join(widgetRoot, entry[0]));
    } catch (error) {
      sendText(res, 500, "UI asset missing.\n");
      return;
    }
    res.writeHead(200, {
      "content-type": entry[1],
      "content-length": body.length,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    });
    res.end(body);
  }

  async function handle(req, res) {
    const method = String(req.method || "GET").toUpperCase();
    const pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;

    if (!["127.0.0.1", "localhost", "[::1]"].includes(hostnameOf(req))) {
      sendError(res, 403, "forbidden-host", "Only localhost hosts are accepted.");
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (!["GET", "HEAD"].includes(method) && !isJsonContentType(req.headers["content-type"])) {
        sendError(res, 415, "unsupported-media-type", "Send Content-Type: application/json for mutating requests.");
        return;
      }
    }

    if (method === "POST" && pathname === "/api/v1/undo") {
      const result = store.undoLast(await readJson(req));
      broadcast(result.state);
      sendJson(res, 200, result);
      return;
    }

    const stepMatch = /^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,80})\/(advance|undo|history)$/.exec(pathname);
    if (stepMatch) {
      const [, id, action] = stepMatch;
      if (action === "history" && method === "GET") {
        sendJson(res, 200, store.history(id));
      } else if (action !== "history" && method === "POST") {
        const result = store[action](id, await readJson(req), readUndoGroup(req));
        broadcast(result.state);
        sendJson(res, 200, result);
      } else {
        sendError(res, 405, "method-not-allowed", "Method not allowed for this path.");
      }
      return;
    }

    if (method === "GET" || method === "HEAD") {
      if (pathname === "/api/v1" || pathname === "/api/v1/") {
        sendJson(res, 200, buildDocs("http://" + req.headers.host));
        return;
      }
      if (pathname === "/api/v1/health") {
        sendJson(res, 200, { ok: true, app: APP_ID, version: VERSION, apiVersion: API_VERSION, pid: process.pid });
        return;
      }
      if (pathname === "/api/v1/state") {
        sendJson(res, 200, { state: store.snapshot() });
        return;
      }
      if (pathname === "/api/v1/events") {
        if (method === "HEAD") {
          sendText(res, 405, "Use GET for SSE.\n");
          return;
        }
        attachSse(req, res);
        return;
      }
      if (method === "HEAD") {
        const entry = ["/", "/ui", "/ui/", "/widget.css", "/widget.js"].includes(pathname);
        if (entry) { res.writeHead(200); res.end(); return; }
      }
      if (pathname.startsWith("/api/")) {
        sendError(res, 404, "not-found", "Unknown API path.");
        return;
      }
      serveStatic(req, res, pathname);
      return;
    }

    if (method === "POST" && pathname === "/api/v1/tasks") {
      const body = await readJson(req);
      const result = store.createTask(body, readUndoGroup(req));
      broadcast(result.state);
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/v1/reset") {
      const result = store.reset(readUndoGroup(req));
      broadcast(result.state);
      sendJson(res, 200, result);
      return;
    }

    if (method === "POST" && pathname === "/api/v1/clear") {
      const result = store.clear(readUndoGroup(req));
      broadcast(result.state);
      sendJson(res, 200, result);
      return;
    }

    if (method === "PUT" && pathname === "/api/v1/active") {
      const body = await readJson(req);
      if (!Object.hasOwn(body, "id")) throw new HttpError(400, "invalid-input", "Body must contain id (string or null).");
      const result = store.setActive(body.id, readUndoGroup(req));
      broadcast(result.state);
      sendJson(res, 200, result);
      return;
    }

    const taskMatch = /^\/api\/v1\/tasks\/([A-Za-z0-9_-]{1,80})$/.exec(pathname);
    if (taskMatch) {
      const id = taskMatch[1];
      if (method === "PATCH") {
        const body = await readJson(req);
        const result = store.patchTask(id, body, readUndoGroup(req));
        broadcast(result.state);
        sendJson(res, 200, result);
        return;
      }
      if (method === "DELETE") {
        const result = store.deleteTask(id, readUndoGroup(req));
        broadcast(result.state);
        sendJson(res, 200, result);
        return;
      }
    }

    if (method === "POST" && pathname === "/api/v1/shutdown") {
      if (shuttingDown) {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        return;
      }
      shuttingDown = true;
      sendJson(res, 200, { ok: true, shuttingDown: true });
      if (typeof opts.onShutdown === "function") {
        setTimeout(opts.onShutdown, 60);
      }
      return;
    }

    if (pathname.startsWith("/api/")) {
      const knownPaths = [
        "/api/v1",
        "/api/v1/",
        "/api/v1/health",
        "/api/v1/state",
        "/api/v1/events",
        "/api/v1/tasks",
        "/api/v1/reset",
        "/api/v1/clear",
        "/api/v1/active",
        "/api/v1/shutdown",
        "/api/v1/undo"
      ];
      if (knownPaths.includes(pathname) || taskMatch) {
        sendError(res, 405, "method-not-allowed", "Method not allowed for this path.");
        return;
      }
      sendError(res, 404, "not-found", "Unknown API path.");
      return;
    }
    sendText(res, 404, "Not found.\n");
  }

  const handler = async function (req, res) {
    try {
      await handle(req, res);
    } catch (error) {
      if (res.writableEnded) return;
      if (error instanceof StoreError) {
        sendError(res, error.status || 400, error.code || "invalid", error.message);
      } else if (error instanceof HttpError) {
        sendError(res, error.status, error.code, error.message);
      } else {
        console.error("attention-bar API error:", error);
        sendError(res, 500, "internal-error", "Internal server error.");
      }
    }
  };
  handler.sseClients = sseClients;
  handler.broadcast = broadcast;
  return handler;
}

function writeRuntime(dataDir, payload) {
  const runtimeFile = path.join(dataDir, "runtime.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(runtimeFile, JSON.stringify(payload, null, 2) + "\n", "utf8");
  return runtimeFile;
}

/**
 * Start a backend. Tests use port 0 + writeRuntime:false; the standalone
 * entrypoint uses these exports with the real data directory.
 */
export async function startServer(options) {
  const opts = options || {};
  const dataDir = path.resolve(opts.dataDir || DEFAULT_DATA_DIR);
  const widgetRoot = path.resolve(opts.widgetRoot || DEFAULT_WIDGET_ROOT);
  const host = "127.0.0.1";
  const requestedPort = opts.port === undefined ? DEFAULT_PORT : opts.port;
  fs.mkdirSync(dataDir, { recursive: true });
  const store = createStore({
    file: path.join(dataDir, "state.json"),
    backupFile: path.join(dataDir, "state.json.bak")
  });

  let api;
  const server = http.createServer(function (req, res) {
    void api(req, res);
  });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const client of api.sseClients) {
      try { client.res.end(); } catch (error) {}
      clearInterval(client.heartbeat);
    }
    api.sseClients.clear();
    await new Promise(function (resolve) {
      server.close(function () { resolve(); });
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    });
    store.close();
    if (opts.writeRuntime !== false) {
      const runtimeFile = path.join(dataDir, "runtime.json");
      try {
        const current = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
        if (current.pid === process.pid) fs.rmSync(runtimeFile, { force: true });
      } catch (ignored) {}
    }
  }
  api = createApp({
    store: store,
    widgetRoot: widgetRoot,
    onShutdown: function () { void close(); }
  });

  await new Promise(function (resolve, reject) {
    function onError(error) {
      server.off("listening", onListening);
      reject(error);
    }
    function onListening() {
      server.off("error", onError);
      resolve();
    }
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });
  const port = server.address().port;
  const url = `http://${host}:${port}`;
  if (opts.writeRuntime !== false) {
    writeRuntime(dataDir, {
      app: APP_ID,
      version: VERSION,
      pid: process.pid,
      port: port,
      host: host,
      url: url,
      startedAt: new Date().toISOString()
    });
  }
  return { server: server, port: port, url: url, store: store, dataDir: dataDir, close: close };
}

async function main() {
  const port = Number(process.env.ATTENTION_BAR_PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("ATTENTION_BAR_PORT must be a valid TCP port.");
    process.exitCode = 1;
    return;
  }
  try {
    const running = await startServer({ port: port });
    console.log(`attention-bar backend listening at ${running.url}`);
    console.log(`data: ${path.join(running.dataDir, "state.json")}`);
    const stop = function () { void running.close(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    if (error && error.code === "EADDRINUSE") {
      console.error(`Port ${port} is already in use. Is another attention-bar backend or program running?`);
    } else {
      console.error("Could not start attention-bar backend:", error);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  void main();
}
