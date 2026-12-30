/**
 * Attention bar — durable local store.
 *
 * Owns one JSON file. Every successful mutation is written atomically first
 * (with the previous file kept as .bak), then made visible in memory.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const MAX_TASKS = 300;
export const MAX_UNDO_STEPS = 40;
export const TASK_LIMITS = Object.freeze({
  title: 120,
  module: 60,
  stoppedAt: 500,
  next: 500
});

const TASK_ID = /^[A-Za-z0-9_-]{1,80}$/;
const UNDO_GROUP = /^[A-Za-z0-9_.:-]{1,120}$/;
const PATCH_FIELDS = new Set(["title", "module", "stoppedAt", "next", "done"]);
const CREATE_FIELDS = new Set(["title", "next", "module", "stoppedAt", "activate"]);

export class StoreError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "StoreError";
    this.code = code;
    this.status = status;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readText(value, max, field) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new StoreError("invalid-state", `${field} must be a string.`);
  if (value.length > max) throw new StoreError("invalid-state", `${field} is longer than ${max} characters.`);
  return value;
}

function readNonEmpty(value, max, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new StoreError("invalid-state", `${field} is required.`);
  }
  if (value.length > max) throw new StoreError("invalid-state", `${field} is longer than ${max} characters.`);
  return value.trim();
}

function readTimestamp(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readStep(entry) {
  if (!isObject(entry) || !["continue", "later", "finish"].includes(entry.outcome) ||
      !Number.isSafeInteger(entry.completedAt) || entry.completedAt < 0) {
    throw new StoreError("invalid-state", "Invalid history entry.");
  }
  return {
    step: readNonEmpty(entry.step, TASK_LIMITS.next, "step"),
    completedAt: entry.completedAt,
    previousStoppedAt: readText(entry.previousStoppedAt, TASK_LIMITS.stoppedAt, "previousStoppedAt"),
    next: entry.outcome === "continue" ? readNonEmpty(entry.next, TASK_LIMITS.next, "next") : "",
    outcome: entry.outcome
  };
}

/**
 * First-run demo data (same five threads as MVP 01).
 * The returned state has no revision; the store attaches it.
 */
export function seedState(now = Date.now()) {
  return {
    version: 1,
    activeId: "ab-os",
    tasks: [
      {
        id: "ab-os",
        title: "RISC-V 五级流水线：补 forwarding 单测",
        module: "操作系统课设",
        stoppedAt: "EX/MEM 数据冒险的第 3 个用例失败，x5 的值不对。",
        next: "打印 MEM 级转发选择信号，对照预期波形。",
        done: false,
        createdAt: now - 2400000
      },
      {
        id: "ab-panel",
        title: "把底部 Bar 的收起状态补上",
        module: "任务面板",
        stoppedAt: "展开态和数据结构已经确定，收起态的提示还没写。",
        next: "给 Bar 加 aria-expanded，并手动测一遍键盘操作。",
        done: false,
        createdAt: now - 1900000
      },
      {
        id: "ab-408",
        title: "操作系统：页面置换",
        module: "408 复习",
        stoppedAt: "LRU 和 Clock 的区别看完了，题还没开始做。",
        next: "做 15 道 LRU / Clock 对比题，把错因标在旁边。",
        done: false,
        createdAt: now - 1200000
      },
      {
        id: "ab-cv",
        title: "图像编码器：ResNet → ViT",
        module: "CV 面试",
        stoppedAt: "ResNet 的笔记整理到残差连接。",
        next: "用一张图讲清 ViT 的 patch embedding。",
        done: false,
        createdAt: now - 800000
      },
      {
        id: "ab-done",
        title: "把三个真问题写清楚",
        module: "任务面板",
        stoppedAt: "",
        next: "",
        done: true,
        createdAt: now - 3600000,
        completedAt: now - 600000
      }
    ]
  };
}

/** Validate and normalize a state document; unknown keys are dropped. */
export function normalizeState(value) {
  if (!isObject(value)) throw new StoreError("invalid-state", "State must be an object.");
  if (value.version !== 1) throw new StoreError("invalid-state", "Unsupported state version.");
  if (!Array.isArray(value.tasks)) throw new StoreError("invalid-state", "State.tasks must be an array.");
  if (value.tasks.length > MAX_TASKS) {
    throw new StoreError("invalid-state", `At most ${MAX_TASKS} tasks are allowed.`);
  }

  const seen = new Set();
  const tasks = value.tasks.map(function (raw, index) {
    if (!isObject(raw)) throw new StoreError("invalid-state", `State.tasks[${index}] must be an object.`);
    if (typeof raw.id !== "string" || !TASK_ID.test(raw.id)) {
      throw new StoreError("invalid-state", `State.tasks[${index}].id is invalid.`);
    }
    if (seen.has(raw.id)) throw new StoreError("invalid-state", `Duplicate task id: ${raw.id}.`);
    seen.add(raw.id);
    if (raw.done !== undefined && typeof raw.done !== "boolean") {
      throw new StoreError("invalid-state", `State.tasks[${index}].done must be a boolean.`);
    }

    const done = raw.done === true;
    const task = {
      id: raw.id,
      title: readText(raw.title, TASK_LIMITS.title, "title"),
      module: readText(raw.module, TASK_LIMITS.module, "module"),
      stoppedAt: readText(raw.stoppedAt, TASK_LIMITS.stoppedAt, "stoppedAt"),
      next: readText(raw.next, TASK_LIMITS.next, "next"),
      done: done,
      createdAt: readTimestamp(raw.createdAt)
    };
    if (raw.history !== undefined) {
      if (!Array.isArray(raw.history)) throw new StoreError("invalid-state", "history must be an array.");
      if (raw.history.length) task.history = raw.history.map(readStep);
    }
    if (done) {
      const completedAt = readTimestamp(raw.completedAt);
      if (completedAt > 0) task.completedAt = completedAt;
    }
    return task;
  });

  let activeId = value.activeId;
  if (activeId === undefined) activeId = null;
  if (activeId !== null && typeof activeId !== "string") {
    throw new StoreError("invalid-state", "State.activeId must be a string or null.");
  }
  if (activeId !== null && !tasks.some(function (task) { return task.id === activeId && !task.done; })) {
    activeId = null;
  }
  return { version: 1, activeId: activeId, tasks: tasks };
}

function clone(value) {
  return structuredClone(value);
}

function normalizeMeta(meta) {
  if (meta === undefined || meta === null) return {};
  if (!isObject(meta)) throw new StoreError("invalid-input", "Invalid request metadata.");
  for (const key of Object.keys(meta)) {
    if (key !== "undoGroup") throw new StoreError("invalid-input", `Unknown metadata field: ${key}.`);
  }
  if (meta.undoGroup !== undefined && (typeof meta.undoGroup !== "string" || !UNDO_GROUP.test(meta.undoGroup))) {
    throw new StoreError("invalid-input", "Invalid undoGroup.");
  }
  return meta.undoGroup === undefined ? {} : { undoGroup: meta.undoGroup };
}

function parseDocument(text) {
  const raw = JSON.parse(text);
  const state = normalizeState(raw);
  const revision = Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 1;
  return { state: state, revision: revision };
}

/**
 * Create a file-backed store. `file` is required; defaults are intentionally
 * not guessed here so tests and the server use an explicit path.
 */
export function createStore(options) {
  const opts = options || {};
  if (typeof opts.file !== "string" || !opts.file) throw new Error("createStore requires options.file");
  const file = path.resolve(opts.file);
  const backupFile = opts.backupFile ? path.resolve(opts.backupFile) : file + ".bak";
  const undoFile = opts.undoFile ? path.resolve(opts.undoFile) : path.join(path.dirname(file), "undo.json");
  const now = typeof opts.now === "function" ? opts.now : Date.now;
  const log = typeof opts.log === "function" ? opts.log : function (message) { console.warn(message); };
  const randomId = typeof opts.randomId === "function" ? opts.randomId : function () { return "ab-" + randomUUID().replace(/-/g, "").slice(0, 16); };
  let state;
  let revision;
  let undoStack = [];

  function snapshotOf(nextState, nextRevision) {
    return { ...clone(nextState), revision: nextRevision };
  }

  function persist(nextState, nextRevision, refreshBackup = true) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = JSON.stringify(snapshotOf(nextState, nextRevision), null, 2) + "\n";
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 });
    try {
      if (refreshBackup && fs.existsSync(file)) {
        try {
          fs.copyFileSync(file, backupFile);
        } catch (error) {
          log(`attention-bar store: could not refresh backup: ${error.message}`);
        }
      }
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch (ignored) {}
      throw error;
    }
  }

  function commit(nextState, options = {}) {
    const meta = options || {};
    const normalized = normalizeState(nextState);
    const nextRevision = revision + 1;
    const changed = JSON.stringify(normalized) !== JSON.stringify(state);
    let nextUndoStack = undoStack;
    if (meta.record !== false && changed) {
      const undoGroup = meta.undoGroup || null;
      const top = undoStack[undoStack.length - 1];
      // One user gesture / one focused edit session = one undo step.
      if (!undoGroup || !top || top.group !== undoGroup) {
        nextUndoStack = undoStack.concat({
          state: clone(state),
          label: meta.label || "操作",
          group: undoGroup,
          at: now()
        });
        if (nextUndoStack.length > MAX_UNDO_STEPS) nextUndoStack = nextUndoStack.slice(-MAX_UNDO_STEPS);
      }
    }
    persist(normalized, nextRevision);
    state = normalized;
    revision = nextRevision;
    if (nextUndoStack !== undoStack) {
      undoStack = nextUndoStack;
      persistUndo();
    }
    return snapshotOf(state, revision);
  }

  function persistUndo() {
    try {
      fs.mkdirSync(path.dirname(undoFile), { recursive: true });
      const text = JSON.stringify({ version: 1, entries: undoStack }, null, 2) + "\n";
      const temp = `${undoFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(temp, text, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(temp, undoFile);
    } catch (error) {
      log(`attention-bar store: could not save undo history: ${error.message}`);
    }
  }

  function loadUndo() {
    try {
      const raw = JSON.parse(fs.readFileSync(undoFile, "utf8"));
      if (!isObject(raw) || raw.version !== 1 || !Array.isArray(raw.entries)) {
        log("attention-bar store: undo file is not valid; ignoring it.");
        undoStack = [];
        return;
      }
      const entries = [];
      for (const entry of raw.entries) {
        if (!isObject(entry) || !isObject(entry.state)) continue;
        try {
          entries.push({
            state: normalizeState(entry.state),
            label: typeof entry.label === "string" ? entry.label.slice(0, 200) : "操作",
            group: typeof entry.group === "string" && UNDO_GROUP.test(entry.group) ? entry.group : null,
            at: readTimestamp(entry.at)
          });
        } catch (error) { /* drop a damaged snapshot; older good ones remain */ }
      }
      undoStack = entries.slice(-MAX_UNDO_STEPS);
    } catch (error) {
      undoStack = [];
      if (error && error.code === "ENOENT") {
        // First start after upgrading from a version without undo.json: keep the
        // last pre-upgrade mutation undoable, using the existing state backup.
        try {
          if (fs.existsSync(backupFile)) {
            const previous = parseDocument(fs.readFileSync(backupFile, "utf8")).state;
            if (JSON.stringify(previous) !== JSON.stringify(state)) {
              undoStack = [{ state: previous, label: "上一步操作", group: null, at: now() }];
            }
          }
        } catch (seedError) {
          log(`attention-bar store: could not seed undo from backup: ${seedError.message}`);
        }
      } else if (error) {
        log(`attention-bar store: could not read undo history: ${error.message}`);
      }
    }
  }

  function load() {
    if (!fs.existsSync(file)) {
      state = seedState(now());
      revision = 1;
      persist(state, revision);
      return;
    }

    try {
      const parsed = parseDocument(fs.readFileSync(file, "utf8"));
      state = parsed.state;
      revision = parsed.revision;
      return;
    } catch (error) {
      log(`attention-bar store: state file is unreadable (${error.message}); trying backup.`);
    }

    try {
      if (fs.existsSync(backupFile)) {
        const parsed = parseDocument(fs.readFileSync(backupFile, "utf8"));
        const corruptBackup = `${file}.corrupt-${Date.now()}`;
        try { fs.copyFileSync(file, corruptBackup); } catch (ignored) {}
        state = parsed.state;
        revision = parsed.revision;
        persist(state, revision, false);
        log(`attention-bar store: recovered state from ${path.basename(backupFile)}; bad file kept as ${path.basename(corruptBackup)}.`);
        return;
      }
    } catch (error) {
      log(`attention-bar store: backup is also unreadable (${error.message}).`);
    }

    const corrupt = `${file}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(file, corrupt); } catch (ignored) {}
    log(`attention-bar store: starting from demo seed; bad file kept as ${path.basename(corrupt)}.`);
    state = seedState(now());
    revision = 1;
    persist(state, revision, false);
  }

  load();
  loadUndo();

  function snapshot() {
    return snapshotOf(state, revision);
  }

  function undoCount() {
    return undoStack.length;
  }

  function undoLast(input = {}) {
    if (input === null || input === undefined) input = {};
    if (!isObject(input)) throw new StoreError("invalid-input", "Request body must be an object.");
    for (const key of Object.keys(input)) {
      if (key !== "expectedRevision") throw new StoreError("invalid-input", `Unknown field: ${key}.`);
    }
    if (Object.hasOwn(input, "expectedRevision")) {
      if (!Number.isSafeInteger(input.expectedRevision)) throw new StoreError("invalid-input", "Invalid revision.");
      if (input.expectedRevision !== revision) throw new StoreError("conflict", "状态已更新，请重新操作。", 409);
    }
    const entry = undoStack[undoStack.length - 1];
    if (!entry) throw new StoreError("conflict", "没有可撤销的操作。", 409);
    const saved = commit(entry.state, { record: false });
    undoStack.pop();
    persistUndo();
    return { state: saved, undone: entry.label || "操作", remaining: undoStack.length };
  }

  function createTask(input, meta) {
    const options = normalizeMeta(meta);
    if (!isObject(input)) throw new StoreError("invalid-input", "Request body must be an object.");
    for (const key of Object.keys(input)) {
      if (!CREATE_FIELDS.has(key)) throw new StoreError("invalid-input", `Unknown field: ${key}.`);
    }
    const title = readNonEmpty(input.title, TASK_LIMITS.title, "title");
    const next = readText(input.next, TASK_LIMITS.next, "next").trim();
    const module = readText(input.module, TASK_LIMITS.module, "module").trim();
    const stoppedAt = readText(input.stoppedAt, TASK_LIMITS.stoppedAt, "stoppedAt").trim();
    if (input.activate !== undefined && typeof input.activate !== "boolean") {
      throw new StoreError("invalid-input", "activate must be a boolean.");
    }
    const task = {
      id: randomId(),
      title: title,
      module: module,
      stoppedAt: stoppedAt,
      next: next,
      done: false,
      createdAt: now()
    };
    const hasActive = state.tasks.some(function (item) { return item.id === state.activeId && !item.done; });
    const nextState = {
      version: 1,
      activeId: input.activate === true || !hasActive ? task.id : state.activeId,
      tasks: state.tasks.concat(task)
    };
    const nextSnapshot = commit(nextState, { label: "新增线程", undoGroup: options.undoGroup });
    return { state: nextSnapshot, task: clone(task) };
  }

  function patchTask(id, patch, meta) {
    const options = normalizeMeta(meta);
    if (typeof id !== "string" || !TASK_ID.test(id)) throw new StoreError("invalid-input", "Invalid task id.");
    if (!isObject(patch)) throw new StoreError("invalid-input", "Request body must be an object.");
    for (const key of Object.keys(patch)) {
      if (!PATCH_FIELDS.has(key)) throw new StoreError("invalid-input", `Unknown field: ${key}.`);
    }
    const existing = state.tasks.find(function (task) { return task.id === id; });
    if (!existing) throw new StoreError("not-found", "Task not found.", 404);
    if (Object.keys(patch).length === 0) {
      return { state: snapshot(), task: clone(existing) };
    }

    const nextTask = clone(existing);
    if (Object.hasOwn(patch, "title")) nextTask.title = readText(patch.title, TASK_LIMITS.title, "title");
    if (Object.hasOwn(patch, "module")) nextTask.module = readText(patch.module, TASK_LIMITS.module, "module").trim();
    if (Object.hasOwn(patch, "stoppedAt")) nextTask.stoppedAt = readText(patch.stoppedAt, TASK_LIMITS.stoppedAt, "stoppedAt").trim();
    if (Object.hasOwn(patch, "next")) nextTask.next = readText(patch.next, TASK_LIMITS.next, "next").trim();
    let activeId = state.activeId;
    if (Object.hasOwn(patch, "done")) {
      if (typeof patch.done !== "boolean") throw new StoreError("invalid-input", "done must be a boolean.");
      if (patch.done && !existing.done) nextTask.completedAt = now();
      if (!patch.done) delete nextTask.completedAt;
      nextTask.done = patch.done;
      if (patch.done && activeId === id) activeId = null;
    }
    const label = Object.hasOwn(patch, "done") ? (patch.done ? "结束线程" : "恢复线程") : "编辑线程";
    const nextSnapshot = commit({
      version: 1,
      activeId: activeId,
      tasks: state.tasks.map(function (task) { return task.id === id ? nextTask : task; })
    }, { label: label, undoGroup: options.undoGroup });
    return { state: nextSnapshot, task: clone(nextTask) };
  }

  function taskById(id) {
    const task = state.tasks.find((item) => item.id === id);
    if (!task) throw new StoreError("not-found", "Task not found.", 404);
    return task;
  }

  function history(id) {
    return { id, history: clone(taskById(id).history || []) };
  }

  function changeStep(id, input, undo, meta) {
    const options = normalizeMeta(meta);
    const task = taskById(id);
    const allowed = undo ? ["expectedRevision", "scope", "restoreActive"] : ["expectedRevision", "next", "later", "finish"];
    if (!isObject(input) || Object.keys(input).some((key) => !allowed.includes(key))) {
      throw new StoreError("invalid-input", "Invalid step request.");
    }
    if (Object.hasOwn(input, "expectedRevision")) {
      if (!Number.isSafeInteger(input.expectedRevision)) throw new StoreError("invalid-input", "Invalid revision.");
      if (input.expectedRevision !== revision) throw new StoreError("conflict", "线程已更新，请重新操作。", 409);
    }
    const entries = task.history || [];
    let updated;
    let activeId = state.activeId;
    let actionLabel = null;
    if (undo && ((input.scope !== undefined && input.scope !== "completion") ||
        (input.restoreActive !== undefined && typeof input.restoreActive !== "boolean"))) {
      throw new StoreError("invalid-input", "Invalid undo options.");
    }
    if (undo && input.scope === "completion") {
      if (!task.done) throw new StoreError("conflict", "线程已恢复。", 409);
      updated = { ...task, done: false };
      delete updated.completedAt;
    } else if (undo) {
      const last = entries.at(-1);
      if (!last) throw new StoreError("conflict", "没有可撤销的步骤。", 409);
      if (task.next !== last.next || task.stoppedAt !== last.step) {
        throw new StoreError("conflict", "步骤或停留点已修改，无法撤销。", 409);
      }
      updated = { ...task, next: last.step, stoppedAt: last.previousStoppedAt, history: entries.slice(0, -1) };
      if (last.outcome === "finish") {
        updated.done = false;
        delete updated.completedAt;
      }
    } else {
      if (task.done || !task.next.trim()) throw new StoreError("conflict", "没有可推进的当前步骤。", 409);
      const choices = ["next", "later", "finish"].filter((key) => Object.hasOwn(input, key));
      if (choices.length !== 1 || (choices[0] !== "next" && input[choices[0]] !== true)) {
        throw new StoreError("invalid-input", "Choose next, later:true or finish:true.");
      }
      const outcome = choices[0] === "next" ? "continue" : choices[0];
      actionLabel = outcome === "continue" ? "继续推进" : outcome === "later" ? "稍后再想" : "结束线程";
      const next = outcome === "continue" ? readNonEmpty(input.next, TASK_LIMITS.next, "next") : "";
      const entry = { step: task.next.trim(), completedAt: now(), previousStoppedAt: task.stoppedAt, next, outcome };
      updated = { ...task, stoppedAt: entry.step, next, history: entries.concat(entry) };
      if (outcome !== "continue" && activeId === id) activeId = null;
      if (outcome === "finish") {
        updated.done = true;
        updated.completedAt = entry.completedAt;
      }
    }
    if (undo && input.restoreActive && !activeId && !updated.done) activeId = id;
    const label = undo ? "撤销上一步" : actionLabel;
    const saved = commit({ ...state, activeId, tasks: state.tasks.map((item) => item.id === id ? updated : item) }, { label, undoGroup: options.undoGroup });
    return { state: saved, task: saved.tasks.find((item) => item.id === id) };
  }

  function deleteTask(id, meta) {
    const options = normalizeMeta(meta);
    if (typeof id !== "string" || !TASK_ID.test(id)) throw new StoreError("invalid-input", "Invalid task id.");
    if (!state.tasks.some(function (task) { return task.id === id; })) {
      throw new StoreError("not-found", "Task not found.", 404);
    }
    const nextSnapshot = commit({
      version: 1,
      activeId: state.activeId === id ? null : state.activeId,
      tasks: state.tasks.filter(function (task) { return task.id !== id; })
    }, { label: "移除线程", undoGroup: options.undoGroup });
    return { state: nextSnapshot };
  }

  function setActive(id, meta) {
    const options = normalizeMeta(meta);
    if (id !== null && typeof id !== "string") throw new StoreError("invalid-input", "id must be a string or null.");
    if (id !== null) {
      const task = state.tasks.find(function (item) { return item.id === id; });
      if (!task) throw new StoreError("not-found", "Task not found.", 404);
      if (task.done) throw new StoreError("invalid-input", "A completed task cannot be the current thread.");
    }
    if (state.activeId === id) return { state: snapshot() };
    return { state: commit({ version: 1, activeId: id, tasks: state.tasks }, { label: id === null ? "放回待做" : "设为正在做", undoGroup: options.undoGroup }) };
  }

  function reset(meta) {
    const options = normalizeMeta(meta);
    return { state: commit(seedState(now()), { label: "重置演示", undoGroup: options.undoGroup }) };
  }

  function clear(meta) {
    const options = normalizeMeta(meta);
    return { state: commit({ version: 1, activeId: null, tasks: [] }, { label: "清空全部", undoGroup: options.undoGroup }) };
  }

  function close() {
    /* No background handles; exists for a symmetric lifecycle API. */
  }

  return {
    file: file,
    backupFile: backupFile,
    snapshot: snapshot,
    createTask: createTask,
    patchTask: patchTask,
    history,
    advance: (id, input, meta) => changeStep(id, input, false, meta),
    undo: (id, input = {}, meta) => changeStep(id, input, true, meta),
    undoLast: undoLast,
    undoCount: undoCount,
    undoFile: undoFile,
    deleteTask: deleteTask,
    setActive: setActive,
    reset: reset,
    clear: clear,
    close: close
  };
}
