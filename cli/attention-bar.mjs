#!/usr/bin/env node
/**
 * Attention bar CLI — the human/Agent entrypoint.
 * It talks to the loopback HTTP backend and auto-starts it when necessary.
 */
import { ensureBackend, backendStatus, stopBackend, preferredPort, DATA_DIR } from "../backend/runtime.mjs";

const HELP = `Attention Bar（一线）命令行

用法：
  node cli/attention-bar.mjs list
  node cli/attention-bar.mjs state --json
  node cli/attention-bar.mjs add "<标题>" [--next "<下一步>"] [--module "<模块>"] [--stopped "<停在这里>"] [--activate]
  node cli/attention-bar.mjs edit <id> [--title "<标题>"] [--next "<下一步>"] [--module "<模块>"] [--stopped "<停在这里>"] [--done true|false]
  node cli/attention-bar.mjs start <id>
  node cli/attention-bar.mjs stop
  node cli/attention-bar.mjs advance <id> (--next "<下一步>" | --later | --finish)
  node cli/attention-bar.mjs history <id>
  node cli/attention-bar.mjs undo [id]        不带 id：全局撤销最近一次操作；带 id：撤销该线程最近一步
  node cli/attention-bar.mjs done <id>
  node cli/attention-bar.mjs reopen <id>
  node cli/attention-bar.mjs rm <id> --yes
  node cli/attention-bar.mjs reset --yes
  node cli/attention-bar.mjs clear --yes
  node cli/attention-bar.mjs backend [status|start|stop]

全局：--json 输出给程序读的 JSON。
说明：add 是创建一条待做线程；当前没有当前项，或传 --activate 时，它会成为当前。
      任何业务命令都会自动拉起本机后端（127.0.0.1:${preferredPort(DATA_DIR)}），数据保存在 ${DATA_DIR}。
`;

function fail(message, code = 1) {
  console.error(message);
  process.exitCode = code;
}

class UsageError extends Error {}

function usageFail(message) {
  throw new UsageError("用法错误：" + message + "\n运行 --help 查看用法。");
}

function parseArgs(raw) {
  const args = [];
  let json = false;
  for (const arg of raw) {
    if (arg === "--json") json = true;
    else args.push(arg);
  }
  return { args, json };
}

function takeFlags(args, valueFlags, booleanFlags) {
  const values = {};
  const booleans = new Set();
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      if (booleanFlags.has(name)) {
        booleans.add(name);
        continue;
      }
      if (valueFlags.has(name)) {
        if (index + 1 >= args.length || args[index + 1].startsWith("--")) {
          usageFail(`--${name} 需要一个值`);
        }
        values[name] = args[index + 1];
        index += 1;
        continue;
      }
      usageFail(`未知参数 ${arg}`);
    }
    positional.push(arg);
  }
  return { values, booleans, positional };
}

function requirePositional(positional, count, label) {
  if (positional.length < count) usageFail(`缺少 ${label}`);
  if (positional.length > count) usageFail(`多余的参数：${positional.slice(count).join(" ")}`);
}

function parseDoneFlag(value) {
  if (value === undefined) return undefined;
  if (value === "true" || value === "1" || value === "yes") return true;
  if (value === "false" || value === "0" || value === "no") return false;
  usageFail("--done 只能是 true 或 false");
}

async function apiConnection() {
  const info = await ensureBackend();
  return info.baseUrl;
}

async function api(base, method, pathname, body) {
  const headers = { accept: "application/json" };
  if (method !== "GET") headers["content-type"] = "application/json";
  const response = await fetch(base + pathname, {
    method: method,
    headers: headers,
    body: method === "GET" ? undefined : JSON.stringify(body === undefined ? {} : body)
  });
  let payload = null;
  try { payload = await response.json(); } catch (error) {}
  if (!response.ok) {
    const message = payload && payload.error && payload.error.message ? payload.error.message : `HTTP ${response.status}`;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function titleOf(task, fallback) {
  const title = task && typeof task.title === "string" ? task.title.trim() : "";
  return title || fallback || "（未命名线程）";
}

function nextOf(task) {
  const next = task && typeof task.next === "string" ? task.next.trim() : "";
  return next || "待定下一步";
}

function summarize(state) {
  const tasks = state.tasks || [];
  const active = tasks.find(function (task) { return task.id === state.activeId && !task.done; });
  const pending = tasks.filter(function (task) { return !task.done && task.id !== state.activeId; });
  const done = tasks.filter(function (task) { return task.done; });
  const lines = [];
  lines.push("当前：");
  if (active) {
    lines.push(`  ● ${active.id}  ${titleOf(active)}`);
    lines.push(`    下一步：${nextOf(active)}`);
    if (active.stoppedAt) lines.push(`    停在这里：${active.stoppedAt}`);
    if (active.module) lines.push(`    模块：${active.module}`);
  } else {
    lines.push("  （没有当前线程）");
  }
  lines.push("");
  lines.push(`待做（${pending.length}）：`);
  if (pending.length === 0) lines.push("  （空）");
  for (const task of pending) {
    lines.push(`  ○ ${task.id}  ${titleOf(task)}${task.module ? "  [" + task.module + "]" : ""}`);
    lines.push(`    下一步：${nextOf(task)}`);
  }
  lines.push("");
  lines.push(`已完成（${done.length}）：`);
  if (done.length === 0) lines.push("  （空）");
  for (const task of done) {
    lines.push(`  ✓ ${task.id}  ${titleOf(task)}${task.module ? "  [" + task.module + "]" : ""}`);
  }
  lines.push("");
  lines.push(`revision ${state.revision} · 数据：${DATA_DIR}`);
  return lines.join("\n");
}

function printMutation(payload, json, message) {
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (message) console.log(message);
  console.log(summarize(payload.state));
}

async function resolveId(base, input, snapshot) {
  const payload = snapshot || await api(base, "GET", "/api/v1/state");
  const tasks = payload.state.tasks;
  const exact = tasks.find(function (task) { return task.id === input; });
  if (exact) return exact;
  const matches = tasks.filter(function (task) { return task.id.startsWith(input); });
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`id 前缀 "${input}" 匹配到多条：${matches.map(function (task) { return task.id; }).join(", ")}`);
  }
  throw new Error(`找不到任务：${input}`);
}

async function commandList(args, json) {
  const flags = takeFlags(args, new Set(), new Set());
  requirePositional(flags.positional, 0, "参数");
  const base = await apiConnection();
  const payload = await api(base, "GET", "/api/v1/state");
  if (json) console.log(JSON.stringify(payload.state, null, 2));
  else console.log(summarize(payload.state));
}

async function commandState(args, json) {
  return commandList(args, json);
}

async function commandAdd(args, json) {
  const flags = takeFlags(args, new Set(["next", "module", "stopped"]), new Set(["activate"]));
  requirePositional(flags.positional, 1, "标题");
  const base = await apiConnection();
  const payload = await api(base, "POST", "/api/v1/tasks", {
    title: flags.positional[0],
    next: flags.values.next,
    module: flags.values.module || "",
    stoppedAt: flags.values.stopped || "",
    activate: flags.booleans.has("activate")
  });
  const task = payload.task;
  const isCurrent = payload.state.activeId === task.id;
  printMutation(payload, json, `已添加 ${task.id}（${isCurrent ? "当前" : "待做"}）：${titleOf(task)}`);
}

async function commandEdit(args, json) {
  const flags = takeFlags(args, new Set(["title", "next", "module", "stopped", "done"]), new Set());
  requirePositional(flags.positional, 1, "任务 id");
  const patch = {};
  if (flags.values.title !== undefined) patch.title = flags.values.title;
  if (flags.values.next !== undefined) patch.next = flags.values.next;
  if (flags.values.module !== undefined) patch.module = flags.values.module;
  if (flags.values.stopped !== undefined) patch.stoppedAt = flags.values.stopped;
  if (flags.values.done !== undefined) patch.done = parseDoneFlag(flags.values.done);
  if (Object.keys(patch).length === 0) usageFail("edit 至少需要 --title / --next / --module / --stopped / --done 之一");
  const base = await apiConnection();
  const task = await resolveId(base, flags.positional[0]);
  const payload = await api(base, "PATCH", "/api/v1/tasks/" + task.id, patch);
  printMutation(payload, json, `已更新 ${task.id}：${titleOf(payload.task || task)}`);
}

async function commandStart(args, json) {
  const flags = takeFlags(args, new Set(), new Set());
  requirePositional(flags.positional, 1, "任务 id");
  const base = await apiConnection();
  const task = await resolveId(base, flags.positional[0]);
  const payload = await api(base, "PUT", "/api/v1/active", { id: task.id });
  printMutation(payload, json, `当前切换为 ${task.id}：${titleOf(task)}`);
}

async function commandStop(args, json) {
  const flags = takeFlags(args, new Set(), new Set());
  requirePositional(flags.positional, 0, "参数");
  const base = await apiConnection();
  const payload = await api(base, "PUT", "/api/v1/active", { id: null });
  printMutation(payload, json, "已把当前线程放回待做。");
}

async function commandStep(action, args, json) {
  const advancing = action === "advance";
  const flags = takeFlags(args, new Set(advancing ? ["next"] : []), new Set(advancing ? ["later", "finish"] : []));
  requirePositional(flags.positional, 1, "任务 id");
  const body = { ...flags.values };
  for (const flag of flags.booleans) body[flag] = true;
  if (advancing && Object.keys(body).length !== 1) usageFail("advance 需要 --next、--later 或 --finish 三选一");
  const base = await apiConnection();
  const snapshot = await api(base, "GET", "/api/v1/state");
  const task = await resolveId(base, flags.positional[0], snapshot);
  const url = "/api/v1/tasks/" + task.id + "/" + action;
  if (action === "history") {
    const payload = await api(base, "GET", url);
    if (json) console.log(JSON.stringify(payload, null, 2));
    else {
      console.log(titleOf(task) + " · " + payload.history.length + " 步");
      for (const entry of payload.history) console.log(new Date(entry.completedAt).toLocaleString("zh-CN"), entry.step);
    }
    return;
  }
  body.expectedRevision = snapshot.state.revision;
  const payload = await api(base, "POST", url, body);
  printMutation(payload, json, (advancing ? "已记录步骤 " : "已撤销上一步 ") + task.id);
}

async function commandUndo(args, json) {
  const flags = takeFlags(args, new Set(), new Set());
  if (flags.positional.length > 1) usageFail("undo 最多接一个任务 id");
  if (flags.positional.length === 1) return commandStep("undo", args, json);
  const base = await apiConnection();
  const payload = await api(base, "POST", "/api/v1/undo", {});
  printMutation(payload, json, `已撤销：${payload.undone || "上一步"}（还可继续撤销 ${payload.remaining ?? 0} 步）`);
}

async function commandDone(args, json) {
  const flags = takeFlags(args, new Set(), new Set());
  requirePositional(flags.positional, 1, "任务 id");
  const base = await apiConnection();
  const task = await resolveId(base, flags.positional[0]);
  const payload = await api(base, "PATCH", "/api/v1/tasks/" + task.id, { done: true });
  printMutation(payload, json, `已完成 ${task.id}：${titleOf(task)}`);
}

async function commandReopen(args, json) {
  const flags = takeFlags(args, new Set(), new Set());
  requirePositional(flags.positional, 1, "任务 id");
  const base = await apiConnection();
  const task = await resolveId(base, flags.positional[0]);
  const payload = await api(base, "PATCH", "/api/v1/tasks/" + task.id, { done: false });
  printMutation(payload, json, `已恢复为待做 ${task.id}：${titleOf(task)}`);
}

async function commandRemove(args, json) {
  const flags = takeFlags(args, new Set(), new Set(["yes"]));
  requirePositional(flags.positional, 1, "任务 id");
  if (!flags.booleans.has("yes")) usageFail("rm 需要 --yes 来确认删除");
  const base = await apiConnection();
  const task = await resolveId(base, flags.positional[0]);
  const payload = await api(base, "DELETE", "/api/v1/tasks/" + task.id);
  printMutation(payload, json, `已移除 ${task.id}：${titleOf(task)}`);
}

async function commandReset(args, json) {
  const flags = takeFlags(args, new Set(), new Set(["yes"]));
  requirePositional(flags.positional, 0, "参数");
  if (!flags.booleans.has("yes")) usageFail("reset 需要 --yes 来确认恢复演示数据");
  const base = await apiConnection();
  const payload = await api(base, "POST", "/api/v1/reset", {});
  printMutation(payload, json, "已恢复 5 条演示线程。");
}

async function commandClear(args, json) {
  const flags = takeFlags(args, new Set(), new Set(["yes"]));
  requirePositional(flags.positional, 0, "参数");
  if (!flags.booleans.has("yes")) usageFail("clear 需要 --yes 来确认清空全部");
  const base = await apiConnection();
  const payload = await api(base, "POST", "/api/v1/clear", {});
  printMutation(payload, json, "已清空全部线程。");
}

async function commandBackend(args, json) {
  const flags = takeFlags(args, new Set(), new Set());
  if (flags.positional.length > 1) usageFail("backend 只能接 status / start / stop");
  const action = flags.positional[0] || "status";
  if (action === "status") {
    const result = await backendStatus();
    if (json) console.log(JSON.stringify(result, null, 2));
    else if (result.running) console.log(`后端运行中：${result.baseUrl}（pid ${result.health.pid}，v${result.health.version}）`);
    else console.log(`后端未运行。端口 ${result.port}；下一次 CLI 或打开悬浮窗会自动拉起。`);
    return;
  }
  if (action === "start") {
    const result = await ensureBackend();
    if (json) console.log(JSON.stringify(result, null, 2));
    else console.log(`后端${result.started ? "已启动" : "已在运行"}：${result.baseUrl}（pid ${result.pid}）`);
    return;
  }
  if (action === "stop") {
    const result = await stopBackend();
    if (json) console.log(JSON.stringify(result, null, 2));
    else if (result.stopped) console.log(`已停止后端（pid ${result.pid}）；数据文件保留，下次启动会读回。`);
    else console.log(result.reason === "not-running" ? "后端本来就没有运行。" : `未能停止后端：${result.reason || "unknown"}`);
    return;
  }
  usageFail("backend 只能接 status / start / stop");
}

async function main() {
  const { args, json } = parseArgs(process.argv.slice(2));
  if (args.length === 0 || args[0] === "--help" || args[0] === "-h" || args[0] === "help") {
    console.log(HELP);
    return;
  }
  if (args[0] === "--version" || args[0] === "-v") {
    console.log("attention-bar 1.0.0");
    return;
  }
  const command = args[0];
  const rest = args.slice(1);
  const commands = {
    list: commandList,
    state: commandState,
    add: commandAdd,
    edit: commandEdit,
    start: commandStart,
    stop: commandStop,
    advance: (args, json) => commandStep("advance", args, json),
    history: (args, json) => commandStep("history", args, json),
    undo: commandUndo,
    done: commandDone,
    reopen: commandReopen,
    rm: commandRemove,
    remove: commandRemove,
    reset: commandReset,
    clear: commandClear,
    backend: commandBackend
  };
  const handler = commands[command];
  if (!handler) {
    usageFail(`未知命令 ${command}`);
    return;
  }
  await handler(rest, json);
}

main().catch(function (error) {
  if (error instanceof UsageError) {
    fail(error.message, 2);
  } else {
    fail(error && error.message ? error.message : String(error));
  }
});
