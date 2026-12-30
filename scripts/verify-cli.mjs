/**
 * Exercise the Agent-facing CLI against the running local backend.
 * Run with ATTENTION_BAR_PORT=47822 and an isolated test server.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "cli", "attention-bar.mjs");
assert.equal(process.env.ATTENTION_BAR_PORT, "47822", "CLI tests require the isolated server on 47822");
const BASE = "http://127.0.0.1:47822";

function cli(args) {
  const stdout = execFileSync(process.execPath, [CLI, "--json", ...args], { cwd: ROOT, encoding: "utf8" });
  return JSON.parse(stdout);
}

async function api(method, pathname, body) {
  const response = await fetch(BASE + pathname, {
    method: method,
    headers: { "content-type": "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body || {})
  });
  return { status: response.status, payload: await response.json() };
}

cli(["list"]);
await api("POST", "/api/v1/reset", {});

const added = cli(["add", "CLI 测试线程", "--next", "跑 CLI 测试", "--module", "工具", "--stopped", "准备开始"]);
assert.equal(added.task.title, "CLI 测试线程");
assert.equal(added.task.next, "跑 CLI 测试");
assert.equal(added.state.activeId, "ab-os", "existing current stays current");
const id = added.task.id;
console.log("PASS CLI add -> parked", id);

const edited = cli(["edit", id.slice(0, 10), "--next", "已经由 CLI 更新"]);
assert.equal(edited.task.next, "已经由 CLI 更新");
console.log("PASS CLI edit accepts a unique id prefix");

const started = cli(["start", id.slice(0, 10)]);
assert.equal(started.state.activeId, id);
console.log("PASS CLI start -> active");

const advanced = cli(["advance", id, "--next", "第二步"]);
assert.equal(advanced.task.stoppedAt, edited.task.next);
assert.equal(advanced.state.activeId, id);
assert.equal(cli(["history", id]).history[0].step, edited.task.next);
assert.equal(cli(["advance", id, "--later"]).state.activeId, null);
assert.equal(cli(["undo", id]).task.next, "第二步");
assert.equal(cli(["advance", id, "--finish"]).task.done, true);
assert.equal(cli(["undo", id]).task.done, false);
cli(["start", id]);
console.log("PASS CLI advance, history, later, finish and undo");

const stopped = cli(["stop"]);
assert.equal(stopped.state.activeId, null);
console.log("PASS CLI stop -> parked");

const done = cli(["done", id]);
assert.equal(done.task.done, true);
assert.equal(done.state.activeId, null);
console.log("PASS CLI done");

const reopened = cli(["reopen", id]);
assert.equal(reopened.task.done, false);
console.log("PASS CLI reopen");

const listed = cli(["list"]);
assert.equal(listed.tasks.length, 6);
assert.ok(listed.tasks.some((task) => task.id === id));
console.log("PASS CLI list --json");

let refused = false;
try { cli(["rm", id]); } catch (error) { refused = /--yes/.test(String(error.stderr || error.message)); }
assert.equal(refused, true, "rm without --yes is refused");
const removed = cli(["rm", id, "--yes"]);
assert.equal(removed.state.tasks.some((task) => task.id === id), false);
console.log("PASS CLI rm requires --yes, then removes");

const quick = cli(["add", "只填标题"]);
assert.equal(quick.task.next, "");
assert.equal(quick.state.activeId, quick.task.id);
console.log("PASS CLI title-only capture when idle");

const undoQuick = cli(["undo"]);
assert.equal(undoQuick.undone, "新增线程");
assert.equal(undoQuick.state.tasks.some((task) => task.id === quick.task.id), false);
assert.equal(undoQuick.remaining >= 1, true);
const undoRemove = cli(["undo"]);
assert.equal(undoRemove.undone, "移除线程");
assert.equal(undoRemove.state.tasks.some((task) => task.id === id), true);
console.log("PASS CLI global undo (no id) steps back multiple actions");

const reset = cli(["reset", "--yes"]);
assert.equal(reset.state.tasks.length, 5);
assert.equal(reset.state.activeId, "ab-os");
console.log("PASS CLI reset --yes");

await api("POST", "/api/v1/reset", {});
console.log("ALL CLI CHECKS PASSED");
