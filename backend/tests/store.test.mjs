import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStore, normalizeState, seedState, StoreError, MAX_UNDO_STEPS } from "../store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(HERE, "_tmp");
let counter = 0;

function tempDir() {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  counter += 1;
  return fs.mkdtempSync(path.join(TMP_ROOT, `store-${process.pid}-${counter}-`));
}

function withStore(fn) {
  const dir = tempDir();
  const file = path.join(dir, "state.json");
  const messages = [];
  try {
    fn({ dir, file, store: createStore({ file, now: () => 1790000000000, log: (m) => messages.push(m) }), messages });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("first run seeds five threads, persists them, and survives a new store instance", () => {
  withStore(({ file, store, messages }) => {
    const initial = store.snapshot();
    assert.equal(initial.version, 1);
    assert.equal(initial.revision, 1);
    assert.equal(initial.activeId, "ab-os");
    assert.deepEqual(initial.tasks.map((t) => t.done), [false, false, false, false, true]);
    assert.equal(initial.tasks.length, 5);
    assert.equal(fs.existsSync(file), true);
    assert.equal(fs.existsSync(file + ".bak"), false);
    assert.equal(messages.length, 0);

    const fresh = createStore({ file, log: (m) => messages.push(m) });
    assert.deepEqual(fresh.snapshot(), initial);
    assert.equal(messages.length, 0);
  });
});

test("createTask adds pending threads by default, can activate, validates input, and saves atomically", () => {
  withStore(({ file, store }) => {
    const added = store.createTask({ title: "  补测试  ", next: " 先跑通一个用例 ", module: " 质量 " });
    assert.equal(added.task.title, "补测试");
    assert.equal(added.task.next, "先跑通一个用例");
    assert.equal(added.task.module, "质量");
    assert.equal(added.task.id.startsWith("ab-"), true);
    assert.equal(added.state.activeId, "ab-os");
    assert.equal(added.state.tasks.length, 6);
    assert.equal(added.state.revision, 2);
    assert.equal(fs.existsSync(file + ".bak"), true);
    const fromDisk = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(fromDisk.revision, 2);
    assert.equal(fromDisk.tasks.length, 6);
    assert.equal(fromDisk.tasks.at(-1).next, "先跑通一个用例");

    const activated = store.createTask({ title: "直接做这个", next: "下一步", activate: true });
    assert.equal(activated.state.activeId, activated.task.id);
    assert.equal(activated.state.revision, 3);

    assert.throws(() => store.createTask({ title: "", next: "x" }), (error) => error instanceof StoreError && error.status === 400);
    assert.throws(() => store.createTask({ title: "x", next: 1 }), /must be a string/);
    assert.throws(() => store.createTask({ title: "x", next: "x".repeat(501) }), /longer than 500/);
    assert.throws(() => store.createTask({ title: "x", next: "y", unknown: true }), /Unknown field/);
    assert.throws(() => store.createTask({ title: "x".repeat(121), next: "y" }), /longer than 120/);
    assert.equal(store.snapshot().revision, 3);
    assert.equal(store.createTask({ title: "x" }).task.next, "");
    assert.equal(store.snapshot().revision, 4);
  });
});

test("patchTask edits fields, completes/reopens, and clears a completed active thread", () => {
  withStore(({ store }) => {
    const patched = store.patchTask("ab-408", { title: "页面置换题", next: "做 20 道题", module: "408", stoppedAt: "做了一半" });
    assert.equal(patched.task.title, "页面置换题");
    assert.equal(patched.task.next, "做 20 道题");
    assert.equal(patched.state.revision, 2);

    const done = store.patchTask("ab-os", { done: true });
    assert.equal(done.task.done, true);
    assert.equal(typeof done.task.completedAt, "number");
    assert.equal(done.state.activeId, null);

    assert.throws(() => store.setActive("ab-os"), /completed task/);
    assert.throws(() => store.patchTask("ab-os", { done: "yes" }), /done must be a boolean/);
    assert.throws(() => store.patchTask("ab-os", { id: "hack" }), /Unknown field/);
    assert.throws(() => store.patchTask("ab-none", { next: "x" }), (error) => error.status === 404);

    const reopened = store.patchTask("ab-os", { done: false });
    assert.equal(reopened.task.done, false);
    assert.equal(Object.hasOwn(reopened.task, "completedAt"), false);
    assert.equal(reopened.state.activeId, null);

    const activated = store.setActive("ab-os");
    assert.equal(activated.state.activeId, "ab-os");
    const unchanged = store.setActive("ab-os");
    assert.equal(unchanged.state.revision, activated.state.revision);
    const parked = store.setActive(null);
    assert.equal(parked.state.activeId, null);
    assert.throws(() => store.setActive("ab-nope"), (error) => error.status === 404);
  });
});

test("delete, reset, and clear remove the expected data while preserving revision semantics", () => {
  withStore(({ store }) => {
    const before = store.snapshot();
    const deleted = store.deleteTask(before.activeId);
    assert.equal(deleted.state.activeId, null);
    assert.equal(deleted.state.tasks.some((t) => t.id === before.activeId), false);
    assert.throws(() => store.deleteTask(before.activeId), (error) => error.status === 404);

    const cleared = store.clear();
    assert.deepEqual(cleared.state.tasks, []);
    assert.equal(cleared.state.activeId, null);
    assert.equal(cleared.state.revision, before.revision + 2);

    const reset = store.reset();
    assert.equal(reset.state.tasks.length, 5);
    assert.equal(reset.state.activeId, "ab-os");
    assert.ok(reset.state.revision > cleared.state.revision);
  });
});

test("snapshot is detached from internal state and normalizeState is strict", () => {
  withStore(({ store }) => {
    const snap = store.snapshot();
    snap.tasks[0].title = "外部篡改";
    snap.tasks.push({ id: "injected" });
    assert.notEqual(store.snapshot().tasks[0].title, "外部篡改");
    assert.equal(store.snapshot().tasks.length, 5);

    const normalized = normalizeState({ ...seedState(1), revision: 99, extra: "drop" });
    assert.equal(Object.hasOwn(normalized, "revision"), false);
    assert.throws(() => normalizeState({ version: 2, tasks: [] }), /Unsupported state version/);
    assert.throws(() => normalizeState({ version: 1, tasks: [{ id: "a b", title: "", next: "", done: false }] }), /\.id is invalid/);
    assert.throws(() => normalizeState({ version: 1, tasks: [seedState(1).tasks[1], seedState(1).tasks[1]] }), /Duplicate task id/);
    assert.equal(normalizeState({ version: 1, activeId: "missing", tasks: [] }).activeId, null);
  });
});

test("undo restores focus only when free, and direct completion preserves step history", () => {
  withStore(({ store }) => {
    const id = "ab-os";
    const advanced = store.advance(id, { next: "继续写测试" });
    const completed = store.patchTask(id, { done: true });
    const options = { scope: "completion", restoreActive: true };
    assert.throws(() => store.undo(id, { ...options, expectedRevision: advanced.state.revision }), { status: 409 });
    assert.throws(() => store.undo(id, { scope: "all" }), { status: 400 });
    assert.throws(() => store.undo(id, { restoreActive: "true" }), { status: 400 });
    const restored = store.undo(id, { ...options, expectedRevision: completed.state.revision });
    assert.deepEqual(restored.task, advanced.task);
    assert.equal(restored.state.activeId, id);
    assert.equal(restored.state.revision, completed.state.revision + 1);
    assert.throws(() => store.undo(id, options), { status: 409 });
    store.advance(id, { finish: true });
    assert.equal(store.undo(id, { restoreActive: true }).state.activeId, id);
    store.patchTask(id, { done: true });
    store.setActive("ab-cv");
    assert.equal(store.undo(id, options).state.activeId, "ab-cv");
  });
});

test("advance and undo persist as single revisions, including after restart", () => {
  withStore(({ store, file }) => {
    const before = store.snapshot();
    const original = before.tasks[0];
    const first = store.advance(original.id, { next: "第二步", expectedRevision: before.revision });
    assert.equal(first.state.revision, before.revision + 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(file + ".bak", "utf8")), before);
    assert.equal(first.state.activeId, original.id);
    assert.equal(first.task.stoppedAt, original.next);
    assert.deepEqual(first.task.history[0], {
      step: original.next, completedAt: 1790000000000, previousStoppedAt: original.stoppedAt, next: "第二步", outcome: "continue"
    });
    const second = store.advance(original.id, { next: "第三步" });
    const reopened = createStore({ file });
    assert.deepEqual(reopened.snapshot(), second.state);
    assert.deepEqual(reopened.undo(original.id).task, first.task);
    assert.deepEqual(reopened.undo(original.id).task, original);
    assert.throws(() => reopened.undo(original.id), { status: 409 });
  });
});

test("later and finish release the correct thread and undo respects another active thread", () => {
  withStore(({ store }) => {
    for (const choice of ["later", "finish"]) {
      store.setActive("ab-os");
      const { state, task } = store.advance("ab-os", { [choice]: true });
      assert.equal(state.activeId, null);
      assert.equal(task.done, choice === "finish");
      assert.equal(task.next, "");
      assert.equal(task.history.length, 1);
      assert.throws(() => store.advance("ab-os", { next: "x" }), { status: 409 });
      store.setActive("ab-cv");
      const undone = store.undo("ab-os");
      assert.equal(undone.state.activeId, "ab-cv");
      assert.equal(undone.task.done, false);
      assert.equal(undone.task.next, seedState().tasks[0].next);
    }
  });
});

test("invalid or stale step requests do not overwrite edits", () => {
  withStore(({ store }) => {
    const id = "ab-os";
    const before = store.snapshot();
    for (const input of [{}, { later: false }, { next: " " }, { next: "x".repeat(501) },
      { finish: true, next: "x" }, { later: true, finish: true }, { result: "x", next: "y" }]) {
      assert.throws(() => store.advance(id, input), { status: 400 });
    }
    assert.throws(() => store.patchTask(id, { history: [] }), { status: 400 });
    assert.throws(() => store.advance(id, { next: "x", expectedRevision: 0 }), { status: 409 });
    assert.deepEqual(store.snapshot(), before);
    store.advance(id, { next: "x" });
    store.patchTask(id, { next: "新的计划" });
    assert.throws(() => store.undo(id), { status: 409 });
    assert.equal(store.snapshot().tasks[0].next, "新的计划");
  });
});

test("a corrupt state file falls back to the previous backup and keeps the bad file for inspection", () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "state.json");
    const log = [];
    const first = createStore({ file, log: (m) => log.push(m) });
    first.createTask({ title: "备份里的一条", next: "下一 步" });
    first.createTask({ title: "最新的会被损坏", next: "下一 步" }); // backup now has one added task
    fs.writeFileSync(file, "{ this is not json", "utf8");

    const recovered = createStore({ file, log: (m) => log.push(m) });
    const snap = recovered.snapshot();
    assert.equal(snap.tasks.length, 6);
    assert.equal(snap.tasks.at(-1).title, "备份里的一条");
    assert.equal(snap.revision, 2);
    assert.ok(log.some((m) => m.includes("trying backup") || m.includes("trying backup")));
    assert.ok(fs.readdirSync(dir).some((name) => name.startsWith("state.json.corrupt-")));
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).tasks.length, 6);
    // Recovery must not overwrite the good backup with the corrupt file.
    assert.equal(JSON.parse(fs.readFileSync(file + ".bak", "utf8")).tasks.length, 6);
    // A second corruption should recover again from that preserved backup.
    fs.writeFileSync(file, "not json again", "utf8");
    const recoveredAgain = createStore({ file, log: (m) => log.push(m) });
    assert.equal(recoveredAgain.snapshot().tasks.length, 6);
    assert.equal(recoveredAgain.snapshot().revision, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function withoutRevision(snapshot) {
  const { revision, ...rest } = snapshot;
  return rest;
}

test("global undo walks back every committed state change, including reset and clear", () => {
  withStore(({ store }) => {
    const states = [store.snapshot()];
    const labels = [];
    function record(label, result) {
      labels.push(label);
      states.push(result.state);
    }
    const initial = store.snapshot();
    const created = store.createTask({ title: "撤销测试", next: "一步" });
    record("新增线程", created);
    const id = created.task.id;
    record("编辑线程", store.patchTask(id, { next: "两步" }));
    record("设为正在做", store.setActive(id));
    record("继续推进", store.advance(id, { next: "三步" }));
    record("结束线程", store.patchTask(id, { done: true }));
    record("移除线程", store.deleteTask(id));
    record("重置演示", store.reset());
    record("清空全部", store.clear());

    let revision = store.snapshot().revision;
    for (let index = states.length - 1; index >= 1; index -= 1) {
      const undone = store.undoLast();
      assert.equal(undone.undone, labels[index - 1]);
      assert.deepEqual(withoutRevision(undone.state), withoutRevision(states[index - 1]));
      assert.equal(undone.state.revision, revision + 1);
      revision += 1;
      assert.equal(undone.remaining, index - 1);
    }
    assert.equal(store.undoCount(), 0);
    assert.throws(() => store.undoLast(), (error) => error instanceof StoreError && error.status === 409);
    assert.deepEqual(withoutRevision(store.snapshot()), withoutRevision(initial));
  });
});

test("global undo groups a focused edit session, persists across restart, and checks expectedRevision", () => {
  withStore(({ file, store }) => {
    const initial = store.snapshot();
    store.patchTask("ab-os", { next: "第一版" }, { undoGroup: "edit:test:1" });
    store.patchTask("ab-os", { next: "第二版" }, { undoGroup: "edit:test:1" });
    store.patchTask("ab-os", { stoppedAt: "改停点" }, { undoGroup: "edit:test:1" });
    assert.equal(store.undoCount(), 1, "same group = one undo step");
    store.createTask({ title: "另一条" });
    assert.equal(store.undoCount(), 2);

    const reopened = createStore({ file });
    assert.equal(reopened.undoCount(), 2, "undo stack survives a new store instance");
    const undoAdd = reopened.undoLast();
    assert.equal(undoAdd.undone, "新增线程");
    assert.equal(undoAdd.state.tasks.some((task) => task.title === "另一条"), false);
    assert.equal(undoAdd.state.tasks[0].next, "第二版");
    assert.equal(undoAdd.state.tasks[0].stoppedAt, "改停点");
    const undoEdit = reopened.undoLast();
    assert.equal(undoEdit.undone, "编辑线程");
    assert.deepEqual(withoutRevision(undoEdit.state), withoutRevision(initial));
    assert.throws(() => reopened.undoLast(), (error) => error instanceof StoreError && error.status === 409);

    const next = reopened.patchTask("ab-os", { next: "新编辑" });
    assert.throws(() => reopened.undoLast({ expectedRevision: next.state.revision - 1 }), (error) => error.status === 409);
    assert.equal(reopened.snapshot().tasks[0].next, "新编辑");
    const undone = reopened.undoLast({ expectedRevision: next.state.revision });
    assert.equal(undone.state.tasks[0].next, initial.tasks[0].next);
    assert.equal(fs.existsSync(reopened.undoFile), true);
  });
});

test("global undo keeps the newest MAX_UNDO_STEPS snapshots and ignores no-change commits", () => {
  withStore(({ store }) => {
    const start = store.snapshot();
    for (let index = 0; index < MAX_UNDO_STEPS + 5; index += 1) {
      store.patchTask("ab-os", { title: "T" + index });
    }
    assert.equal(store.undoCount(), MAX_UNDO_STEPS);
    const beforeNoop = store.undoCount();
    store.patchTask("ab-os", { title: "T" + (MAX_UNDO_STEPS + 4) });
    assert.equal(store.undoCount(), beforeNoop, "no-change patch adds no undo step");
    for (let index = 0; index < MAX_UNDO_STEPS; index += 1) store.undoLast();
    assert.equal(store.snapshot().tasks[0].title, "T4");
    assert.equal(store.undoCount(), 0);
    assert.notEqual(start.tasks[0].title, "T4");
  });
});

test("a legacy data directory without undo.json seeds one undo step from state.json.bak", () => {
  withStore(({ file, store }) => {
    const initial = store.snapshot();
    const edited = store.patchTask("ab-os", { next: "升级前最后一步" });
    assert.equal(edited.state.tasks[0].next, "升级前最后一步");
    fs.rmSync(path.join(path.dirname(file), "undo.json"));

    const reopened = createStore({ file });
    assert.equal(reopened.undoCount(), 1);
    const undone = reopened.undoLast();
    assert.equal(undone.undone, "上一步操作");
    assert.deepEqual(withoutRevision(undone.state), withoutRevision(initial));
  });
});
