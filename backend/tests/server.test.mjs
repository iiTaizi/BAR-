import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../server.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(HERE, "_tmp");
let counter = 0;

function tempDir() {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  counter += 1;
  return fs.mkdtempSync(path.join(TMP_ROOT, `server-${process.pid}-${counter}-`));
}

async function jsonRequest(base, method, pathname, body, extraHeaders) {
  const headers = { accept: "application/json", ...(extraHeaders || {}) };
  if (method !== "GET" && !headers["content-type"]) headers["content-type"] = "application/json";
  const response = await fetch(base + pathname, {
    method: method,
    headers: headers,
    body: method === "GET" ? undefined : JSON.stringify(body === undefined ? {} : body)
  });
  let payload = null;
  try { payload = await response.json(); } catch (error) {}
  return { response, payload };
}

async function start(dataDir, extra) {
  return startServer({ dataDir, port: 0, writeRuntime: false, ...(extra || {}) });
}

test("API: health, discovery, state, create, edit, activate, complete, delete, reset", async () => {
  const dir = tempDir();
  const runtime = await start(dir);
  try {
    let result = await jsonRequest(runtime.url, "GET", "/api/v1/health");
    assert.equal(result.response.status, 200);
    assert.equal(result.payload.app, "attention-bar");
    assert.equal(result.payload.ok, true);

    result = await jsonRequest(runtime.url, "GET", "/api/v1");
    assert.equal(result.payload.apiVersion, 1);
    assert.ok(result.payload.endpoints.some((e) => e.path === "/api/v1/tasks/:id"));
    assert.ok(result.payload.cli.includes("attention-bar.mjs"));

    result = await jsonRequest(runtime.url, "GET", "/api/v1/state");
    assert.equal(result.payload.state.tasks.length, 5);
    assert.equal(result.payload.state.revision, 1);

    result = await jsonRequest(runtime.url, "POST", "/api/v1/tasks", {
      title: "从 HTTP 添加",
      next: "让 Agent 写入",
      module: "测试"
    });
    assert.equal(result.response.status, 200);
    assert.equal(result.payload.task.title, "从 HTTP 添加");
    assert.equal(result.payload.state.activeId, "ab-os");
    assert.equal(result.payload.state.tasks.length, 6);
    const newId = result.payload.task.id;

    result = await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/" + newId, { next: "Agent 已修改下一步" });
    assert.equal(result.payload.task.next, "Agent 已修改下一步");
    assert.equal(result.payload.state.revision, 3);

    result = await jsonRequest(runtime.url, "PUT", "/api/v1/active", { id: newId });
    assert.equal(result.payload.state.activeId, newId);

    result = await jsonRequest(runtime.url, "POST", "/api/v1/tasks", { title: "自动成为当前", next: "没有当前时", activate: true });
    assert.equal(result.payload.state.activeId, result.payload.task.id);
    const secondId = result.payload.task.id;

    result = await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/" + secondId, { done: true });
    assert.equal(result.payload.task.done, true);
    assert.equal(result.payload.state.activeId, null);

    result = await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/" + secondId, { done: false });
    assert.equal(result.payload.task.done, false);
    assert.equal(result.payload.state.activeId, null);

    result = await jsonRequest(runtime.url, "PUT", "/api/v1/active", { id: null });
    assert.equal(result.payload.state.activeId, null);

    result = await jsonRequest(runtime.url, "DELETE", "/api/v1/tasks/" + newId);
    assert.equal(result.payload.state.tasks.some((task) => task.id === newId), false);

    result = await jsonRequest(runtime.url, "POST", "/api/v1/clear", {});
    assert.deepEqual(result.payload.state.tasks, []);
    result = await jsonRequest(runtime.url, "POST", "/api/v1/reset", {});
    assert.equal(result.payload.state.tasks.length, 5);
    assert.equal(result.payload.state.activeId, "ab-os");

    result = await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/does-not-exist", { next: "x" });
    assert.equal(result.response.status, 404);
    assert.equal(result.payload.error.code, "not-found");
    result = await jsonRequest(runtime.url, "POST", "/api/v1/tasks", { title: "x" });
    assert.equal(result.response.status, 200);
    assert.equal(result.payload.task.next, "");
    assert.equal(result.payload.state.activeId, "ab-os");
    result = await jsonRequest(runtime.url, "POST", "/api/v1/tasks", { title: "  " });
    assert.equal(result.response.status, 400);
    assert.match(result.payload.error.message, /title is required/);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("step endpoints expose history and guard against stale revisions", async () => {
  const dir = tempDir();
  const runtime = await start(dir);
  try {
    const request = (method, action, body) => jsonRequest(runtime.url, method, "/api/v1/tasks/ab-os/" + action, body);
    assert.deepEqual((await request("GET", "history")).payload.history, []);
    const advanced = await request("POST", "advance", { next: "再测一次", expectedRevision: 1 });
    assert.equal(advanced.payload.state.revision, 2);
    assert.equal(advanced.payload.task.next, "再测一次");
    assert.deepEqual((await request("GET", "history")).payload.history, advanced.payload.task.history);
    assert.equal((await request("POST", "undo", { expectedRevision: 1 })).response.status, 409);
    assert.equal((await request("GET", "advance")).response.status, 405);
    assert.equal((await request("POST", "undo", { expectedRevision: 2 })).payload.state.revision, 3);
    assert.deepEqual((await request("GET", "history")).payload.history, []);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mutating API requires JSON content-type, API rejects unknown paths, static UI stays available", async () => {
  const dir = tempDir();
  const runtime = await start(dir);
  try {
    const plain = await fetch(runtime.url + "/api/v1/tasks", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ title: "x", next: "y" })
    });
    assert.equal(plain.status, 415);

    const unknown = await jsonRequest(runtime.url, "GET", "/api/v1/nope");
    assert.equal(unknown.response.status, 404);
    assert.equal(unknown.payload.error.code, "not-found");
    const wrongMethod = await jsonRequest(runtime.url, "POST", "/api/v1/state", {});
    assert.equal(wrongMethod.response.status, 405);

    const unknownStatic = await fetch(runtime.url + "/nope.txt");
    assert.equal(unknownStatic.status, 404);

    const fontCss = await fetch(runtime.url + "/fonts/inter/index.css");
    assert.equal(fontCss.status, 200);
    assert.match(fontCss.headers.get("content-type"), /text\/css/);
    assert.match(await fontCss.text(), /Inter Variable/);
    const fontFile = await fetch(runtime.url + "/fonts/noto-sans-sc/files/noto-sans-sc-chinese-simplified-wght-normal-1.woff2");
    assert.equal(fontFile.status, 200);
    assert.equal(fontFile.headers.get("content-type"), "font/woff2");
    const escapedFont = await fetch(runtime.url + "/fonts/%2e%2e/%2e%2e/package.json");
    assert.equal(escapedFont.status, 404);

    // A local-host Host header is enforced to make DNS rebinding less useful.
    const status = await new Promise(function (resolve, reject) {
      const req = http.request({
        host: "127.0.0.1",
        port: runtime.port,
        path: "/api/v1/health",
        headers: { host: "evil.example" }
      }, function (res) { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SSE sends the initial state and a new snapshot after every mutation", async () => {
  const dir = tempDir();
  const runtime = await start(dir);
  const controller = new AbortController();
  try {
    const response = await fetch(runtime.url + "/api/v1/events", { signal: controller.signal });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    async function readStateEvent() {
      for (;;) {
        while (!buffer.includes("\n\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("SSE stream ended");
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        const frame = buffer.slice(0, buffer.indexOf("\n\n"));
        buffer = buffer.slice(buffer.indexOf("\n\n") + 2);
        const dataLine = frame.split("\n").find((line) => line.startsWith("data: "));
        if (dataLine) return JSON.parse(dataLine.slice(6));
      }
    }
    const initial = await readStateEvent();
    assert.equal(initial.state.tasks.length, 5);
    assert.equal(initial.state.revision, 1);

    const added = await jsonRequest(runtime.url, "POST", "/api/v1/tasks", { title: "SSE 推送", next: "看到我" });
    assert.equal(added.response.status, 200);
    const pushed = await readStateEvent();
    assert.equal(pushed.state.revision, 2);
    assert.equal(pushed.state.tasks.at(-1).title, "SSE 推送");
  } finally {
    controller.abort();
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("data survives backend close, restart, and runtime file lifecycle", async () => {
  const dir = tempDir();
  let runtime = await startServer({ dataDir: dir, port: 0, writeRuntime: true });
  const runtimeFile = path.join(dir, "runtime.json");
  try {
    const meta = JSON.parse(fs.readFileSync(runtimeFile, "utf8"));
    assert.equal(meta.port, runtime.port);
    assert.equal(meta.pid, process.pid);
    const added = await jsonRequest(runtime.url, "POST", "/api/v1/tasks", { title: "重启后还要在", next: "读回来" });
    const id = added.payload.task.id;
    await runtime.close();
    assert.equal(fs.existsSync(runtimeFile), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8")).tasks.some((task) => task.id === id), true);

    runtime = await startServer({ dataDir: dir, port: 0, writeRuntime: false });
    const after = await jsonRequest(runtime.url, "GET", "/api/v1/state");
    assert.equal(after.payload.state.tasks.some((task) => task.id === id), true);
    assert.equal(after.payload.state.tasks.find((task) => task.id === id).title, "重启后还要在");
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/v1/shutdown closes the backend cleanly", async () => {
  const dir = tempDir();
  const runtime = await start(dir);
  const closed = new Promise(function (resolve) { runtime.server.once("close", resolve); });
  try {
    const result = await jsonRequest(runtime.url, "POST", "/api/v1/shutdown", {});
    assert.equal(result.payload.shuttingDown, true);
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("backend did not close")), 3000))
    ]);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("global undo endpoint reverts the last state change and coalesces grouped edits", async () => {
  const dir = tempDir();
  const runtime = await start(dir);
  try {
    const before = (await jsonRequest(runtime.url, "GET", "/api/v1/state")).payload.state;
    const original = before.tasks[0];
    const edited = await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/ab-os", { title: "先改标题" });
    assert.equal(edited.payload.state.revision, 2);
    const group = { "x-attention-undo-group": "edit:server-test:1" };
    await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/ab-os", { next: "第一步" }, group);
    const grouped = await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/ab-os", { stoppedAt: "停点" }, group);
    assert.equal(grouped.payload.state.revision, 4);

    const undoEdit = await jsonRequest(runtime.url, "POST", "/api/v1/undo", {});
    assert.equal(undoEdit.response.status, 200);
    assert.equal(undoEdit.payload.undone, "编辑线程");
    assert.equal(undoEdit.payload.remaining, 1);
    assert.equal(undoEdit.payload.state.revision, 5);
    assert.equal(undoEdit.payload.state.tasks[0].title, "先改标题");
    assert.equal(undoEdit.payload.state.tasks[0].next, original.next);
    assert.equal(undoEdit.payload.state.tasks[0].stoppedAt, original.stoppedAt);

    const undoAll = await jsonRequest(runtime.url, "POST", "/api/v1/undo", {});
    assert.equal(undoAll.response.status, 200);
    assert.equal(undoAll.payload.undone, "编辑线程");
    assert.equal(undoAll.payload.remaining, 0);
    assert.equal(undoAll.payload.state.revision, 6);
    const { revision, ...restored } = undoAll.payload.state;
    const { revision: ignored, ...expected } = before;
    assert.deepEqual(restored, expected);

    const empty = await jsonRequest(runtime.url, "POST", "/api/v1/undo", {});
    assert.equal(empty.response.status, 409);
    assert.match(empty.payload.error.message, /没有可撤销/);

    const beforeBad = (await jsonRequest(runtime.url, "GET", "/api/v1/state")).payload.state;
    const badHeader = await jsonRequest(runtime.url, "PATCH", "/api/v1/tasks/ab-os", { title: "不应生效" }, { "x-attention-undo-group": "has spaces" });
    assert.equal(badHeader.response.status, 400);
    assert.deepEqual((await jsonRequest(runtime.url, "GET", "/api/v1/state")).payload.state, beforeBad);
  } finally {
    await runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
