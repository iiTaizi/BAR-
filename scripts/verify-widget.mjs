/**
 * Real-browser acceptance test for the standalone widget UI.
 * Uses an isolated test backend (default 127.0.0.1:47822) so live data is
 * never reset by the test.
 * Run: ATTENTION_BAR_VERIFY_BASE=http://127.0.0.1:47822 node scripts/verify-widget.mjs
 */
import assert from "node:assert/strict";
import { openPage, sleep } from "./cdp.mjs";

const BASE = process.env.ATTENTION_BAR_VERIFY_BASE || "http://127.0.0.1:47822";
assert.equal(BASE, "http://127.0.0.1:47822", "Widget tests require the isolated server");

async function api(method, pathname, body) {
  const response = await fetch(BASE + pathname, {
    method: method,
    headers: { "content-type": "application/json", accept: "application/json" },
    body: method === "GET" ? undefined : JSON.stringify(body === undefined ? {} : body)
  });
  const payload = await response.json();
  if (!response.ok) throw new Error("API " + response.status + ": " + JSON.stringify(payload));
  return payload;
}

async function waitFor(read, label, timeout = 4500) {
  const started = Date.now();
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error("Timed out waiting for " + label);
    await sleep(80);
  }
}

async function waitForState(predicate, label) {
  return waitFor(async function () {
    const payload = await api("GET", "/api/v1/state");
    return predicate(payload.state) ? payload.state : null;
  }, label);
}

async function setField(page, selector, value) {
  const result = await page.evaluate(`(function () {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: "missing element" };
    el.focus();
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return { ok: true, value: el.value };
  })()`);
  assert.equal(result.ok, true, "setField " + selector);
  await sleep(60);
}

const page = await openPage({ url: BASE + "/", width: 640, height: 840 });
async function captureWidget(name) {
  const height = await page.evaluate("Math.ceil(document.querySelector('#app').getBoundingClientRect().height)");
  await page.screenshot("screenshots/widget-v6-" + name + ".png", { clip: { x: 0, y: 0, width: 640, height } });
}
let addedId = null;
try {
  await api("POST", "/api/v1/reset", {});
  await page.evaluate("location.reload()");
  await page.waitForEvent("Page.loadEventFired");
  await waitFor(async function () {
    return await page.evaluate("Boolean(document.querySelector('.bar-main[aria-expanded]'))");
  }, "initial bar render");
  await sleep(450);
  assert.equal(page.errors.length, 0, "no browser errors after load: " + page.errors.join(" | "));

  const collapsed = await page.evaluate("document.getElementById('app').innerText");
  assert.ok(collapsed.includes("正在做"), "state word on bar");
  assert.ok(collapsed.includes("RISC-V 五级流水线：补 forwarding 单测"), "current title on bar");
  assert.ok(collapsed.includes("3 条待做"), "parked count on bar");
  assert.equal(await page.evaluate("document.querySelector('.bar-main').getAttribute('aria-expanded')"), "false");
  const collapsedHeight = await page.evaluate("Math.ceil(document.getElementById('app').getBoundingClientRect().height)");
  assert.ok(collapsedHeight >= 55 && collapsedHeight <= 95, "collapsed height is compact: " + collapsedHeight);
  console.log("PASS collapsed white-blue bar text, count, aria-expanded=false, height=" + collapsedHeight);

  await captureWidget("collapsed");

  // Expand by clicking the bar.
  await page.evaluate("document.querySelector('.bar-main').focus(); document.querySelector('.bar-main').click()");
  await waitFor(async function () { return await page.evaluate("Boolean(document.getElementById('ab-panel'))"); }, "panel open");
  await sleep(260);
  assert.equal(await page.evaluate("document.querySelector('.bar-main').getAttribute('aria-expanded')"), "true");
  assert.equal(await page.evaluate("document.querySelectorAll('.add-hint,.empty-hint,.quick-help').length"), 0);
  assert.equal(await page.evaluate("document.querySelector('.foot-hint').textContent"), "");
  const expanded = await page.evaluate("document.getElementById('app').innerText");
  for (const fragment of ["正在做", "停在这里", "当前步骤", "完成这一步", "待做", "已完成", "重置演示", "清空全部"]) {
    assert.ok(expanded.includes(fragment), "expanded panel should include " + fragment);
  }
  assert.equal(await page.evaluate("document.activeElement.getAttribute('data-focus')"), "bar-main", "focus stays on bar after opening");
  assert.equal(await page.evaluate("document.querySelector('#current-title').value"), "RISC-V 五级流水线：补 forwarding 单测");
  assert.equal(await page.evaluate("document.querySelector('.bar-title, .bar-next') !== null"), false, "no duplicate summary when expanded");
  assert.ok(await page.evaluate("document.querySelector('.bar .new-thread-btn') !== null"), "new thread is in the header");
  assert.ok(await page.evaluate("document.querySelector('.panel').scrollHeight <= document.querySelector('.panel').clientHeight"), "all seeded rows and footer fit");
  console.log("PASS bar click expands panel, focus remains on bar, active fields render without tags");

  // Tab order follows the visible controls from left to right.
  const tabOrder = await page.evaluate(`(function(){
    const list = Array.from(document.querySelectorAll('.bar button, .panel button, .panel input, .panel textarea, .panel summary'))
      .filter((el) => !el.disabled && el.tabIndex !== -1)
      .map((el) => el.getAttribute('data-focus') || el.getAttribute('data-action') || el.id || el.tagName);
    return list.slice(0, 12);
  })()`);
  assert.equal(tabOrder[0], "bar-main", "bar is first in keyboard order");
  assert.deepEqual(tabOrder.slice(0, 4), ["bar-main", "quick-button", "add-button", "chevron"]);
  assert.ok(tabOrder.indexOf("title") > tabOrder.indexOf("add-button"), "title follows the new-thread button");
  console.log("PASS DOM/keyboard order: " + tabOrder.join(" → "));

  await captureWidget("expanded");

  // Edit "next" through the real input event path; wait for debounce save.
  const newNext = "打印 MEM 级转发选择信号，并对照预期波形。";
  await setField(page, '[data-focus="next"]', newNext);
  assert.equal(await page.evaluate("document.getElementById('save-indicator').dataset.state"), "saving");
  await waitForState((s) => s.tasks.find((t) => t.id === "ab-os").next === newNext, "debounced next save");
  await waitFor(async function () { return (await page.evaluate("document.getElementById('save-indicator').dataset.state")) === "saved"; }, "save indicator saved");
  assert.equal(await page.evaluate("document.activeElement.getAttribute('data-focus')"), "next", "focus preserved after save re-render");
  await page.evaluate("document.querySelector('.bar-main').click()");
  assert.equal(await page.evaluate("document.querySelector('.bar-next-text').innerText"), newNext, "bar mirrors the saved next step");
  await page.evaluate("document.querySelector('.bar-main').click()");
  console.log("PASS edit + 600ms debounce + save; focus survives re-render; bar mirror updates");

  // New-thread form: validation, then add a parked thread.
  await page.evaluate("document.querySelector('[data-action=\"open-add\"]').click()");
  await waitFor(async function () { return await page.evaluate("Boolean(document.querySelector('.add-form'))"); }, "add form open");
  await sleep(120);
  assert.equal(await page.evaluate("document.activeElement.getAttribute('data-focus')"), "add-title");
  await page.evaluate("document.querySelector('.add-form button[type=\"submit\"]').click()");
  await sleep(160);
  assert.ok((await page.evaluate("document.getElementById('app').innerText")).includes("请输入标题"), "empty title validation shown");
  await setField(page, '[data-focus="add-title"]', "从悬浮窗添加的线程");
  assert.equal(await page.evaluate("document.querySelector('#add-form-error')"), null);
  await setField(page, '[data-focus="add-module"]', "工具");
  await setField(page, '[data-focus="add-next"]', "把 Agent 接口写进 README");
  await setField(page, '[data-focus="add-stopped"]', "表单已经摆好");
  await captureWidget("add-form");
  await page.evaluate("document.querySelector('.add-form button[type=\"submit\"]').click()");
  const addedState = await waitForState((s) => s.tasks.length === 6 && s.tasks.some((t) => t.title === "从悬浮窗添加的线程"), "add thread");
  addedId = addedState.tasks.find((t) => t.title === "从悬浮窗添加的线程").id;
  await sleep(240);
  assert.equal(await page.evaluate("Boolean(document.querySelector('.add-form'))"), false, "form closes after add");
  assert.equal(await page.evaluate("document.querySelector('.bar-main').getAttribute('aria-expanded')"), "true");
  const afterAdd = await page.evaluate("document.getElementById('app').innerText");
  assert.ok(afterAdd.includes("从悬浮窗添加的线程"), "new thread is visible");
  assert.equal(await page.evaluate("document.querySelector('.lane--pending .lane-count').innerText"), "4", "count is updated");
  assert.equal(await page.evaluate("document.querySelector('#current-title').value"), "RISC-V 五级流水线：补 forwarding 单测", "existing current is not stolen by add");
  console.log("PASS add form validation + add parked thread without stealing the current");

  // An Agent edit over HTTP must arrive over SSE without a browser refresh.
  await api("PATCH", "/api/v1/tasks/ab-panel", { next: "来自 Codex 的下一步" });
  await waitFor(async function () {
    return (await page.evaluate("document.getElementById('app').innerText")).includes("来自 Codex 的下一步");
  }, "SSE agent edit visible");
  console.log("PASS external HTTP edit appears in the open widget via SSE");

  // Continue a parked thread -> becomes current; focus lands on title.
  await page.evaluate("document.querySelector('[data-action=\"resume\"][data-id=\"ab-panel\"]').click()");
  await waitForState((s) => s.activeId === "ab-panel", "resume");
  await waitFor(async function () { return await page.evaluate("document.querySelector('#current-title')?.value === '把底部 Bar 的收起状态补上'"); }, "resumed title");
  await sleep(180);
  assert.equal(await page.evaluate("document.activeElement.getAttribute('data-focus')"), "title", "focus moves to title after resume");
  console.log("PASS parked thread becomes current; focus moves to title");

  // Advance a step, park it, finish it and undo from the three lanes.
  const click = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const focused = (key) => waitFor(() => page.evaluate(`document.activeElement.dataset.focus === '${key}'`), "focus " + key);
  const currentTask = (s) => s.tasks.find((t) => t.id === "ab-panel");
  const pressUndo = async () => {
    for (const type of ["keyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", { type, key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 });
    }
    await sleep(160);
  };
  const original = currentTask((await api("GET", "/api/v1/state")).state);
  await click(".bar-main");
  await click(".quick-step");
  await focused("step-next");
  assert.equal(await page.evaluate("document.querySelectorAll('[data-form=advance] textarea, [data-form=advance] input').length"), 1);
  await page.send("Input.insertText", { text: "跑一次键盘测试" });
  await page.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))");
  assert.equal(await page.evaluate("document.activeElement.dataset.focus"), "step-next");
  await captureWidget("handoff");
  await page.send("Input.dispatchKeyEvent", {type:"keyDown", key:"Enter", code:"Enter", windowsVirtualKeyCode:13});
  await page.send("Input.dispatchKeyEvent", {type:"keyUp", key:"Enter", code:"Enter", windowsVirtualKeyCode:13});
  const stepped = await waitForState((s) => currentTask(s).next === "跑一次键盘测试", "advance");
  assert.equal(stepped.activeId, original.id);
  assert.equal(currentTask(stepped).stoppedAt, original.next);
  assert.equal(currentTask(stepped).history.length, 1);
  await focused("next");
  await click(".card--current .steps summary");
  await sleep(100);
  await captureWidget("history");
  await pressUndo();
  await waitForState((s) => currentTask(s).next === original.next, "undo current");
  await sleep(100);
  await click("[data-action=begin-step]");
  await focused("step-next");
  await click("[data-action=step-later]");
  await waitForState((s) => s.activeId === null && !currentTask(s).next, "later");
  await sleep(120);
  assert.ok(await page.evaluate("document.querySelector('[data-card-id=ab-panel]').innerText.includes('待定下一步')"));
  await click("[data-card-id=ab-panel] [data-action=resume]");
  await focused("next");
  await page.send("Input.insertText", { text: "整理测试记录" });
  await click("[data-action=begin-step]");
  await focused("step-next");
  await click("[data-action=step-finish]");
  const ended = await waitForState((s) => currentTask(s).done, "finish");
  assert.equal(currentTask(ended).history.length, 2);
  await sleep(150);
  await click(".done-summary");
  await click("[data-card-id=ab-panel] .steps summary");
  await pressUndo();
  await waitForState((s) => !currentTask(s).done && currentTask(s).next === "整理测试记录", "undo finish");
  assert.equal((await api("GET", "/api/v1/state")).state.activeId, "ab-panel", "undo finish restores the thread as current");
  await sleep(160);
  await click("[data-action=begin-step]");
  await focused("step-next");
  await click("[data-action=step-cancel]");
  await focused("begin-step");
  assert.equal(currentTask((await api("GET", "/api/v1/state")).state).history.length, 1);
  await api("POST", "/api/v1/tasks/ab-panel/advance", {next:"由 Agent 推进"});
  await waitFor(() => page.evaluate("document.querySelector('#current-next')?.value === '由 Agent 推进'"), "step SSE");
  console.log("PASS quick step, IME, Enter, undo, later, resume, finish, cancel, agent advance");

  // Direct thread completion is independent of step completion.
  await click(".thread-menu summary");
  await page.evaluate("document.querySelector('[data-action=\"complete\"]').click()");
  await waitForState((s) => s.activeId === null && s.tasks.find((t) => t.id === "ab-panel").done === true, "complete");
  await sleep(260);
  assert.ok((await page.evaluate("document.getElementById('app').innerText")).includes("暂无当前线程"));
  assert.equal(await page.evaluate("document.activeElement.getAttribute('data-focus')?.startsWith('pending-main-')"), true, "focus moves to first parked row");
  console.log("PASS complete active thread; empty-current copy; focus returns to first parked row");

  // Restore a done thread.
  await page.evaluate("document.querySelector('.done-summary').click()");
  await sleep(180);
  await page.evaluate("document.querySelector('[data-action=\"restore\"][data-id=\"ab-panel\"]').click()");
  await waitForState((s) => s.tasks.find((t) => t.id === "ab-panel").done === false, "restore");
  await sleep(200);
  assert.ok((await page.evaluate("document.getElementById('app').innerText")).includes("把底部 Bar 的收起状态补上"));
  console.log("PASS restore completed thread back to parked");

  // Delete a parked thread (confirm auto-accepted for this test).
  await page.evaluate("window.confirm = function(){ return true; }");
  await page.evaluate(`document.querySelector('[data-action="remove-task"][data-id="${addedId}"]').click()`);
  await waitForState((s) => !s.tasks.some((t) => t.id === addedId), "delete");
  await sleep(180);
  assert.equal((await page.evaluate("document.getElementById('app').innerText")).includes("从悬浮窗添加的线程"), false);
  console.log("PASS delete a parked thread");

  // Reset demo; clear.
  await page.evaluate("document.querySelector('[data-action=\"reset-demo\"]').click()");
  await waitForState((s) => s.tasks.length === 5 && s.activeId === "ab-os", "reset demo");
  await sleep(200);
  assert.equal(await page.evaluate("document.querySelector('#current-title').value"), "RISC-V 五级流水线：补 forwarding 单测");
  await page.evaluate("document.querySelector('[data-action=\"clear-all\"]').click()");
  await waitForState((s) => s.tasks.length === 0, "clear all");
  await sleep(200);
  const clearedText = await page.evaluate("document.getElementById('app').innerText");
  assert.ok(clearedText.includes("暂无当前线程"), "empty active copy");
  assert.ok(clearedText.includes("暂无待做线程"), "empty pending copy");
  console.log("PASS reset demo and clear all");

  // Escape closes the panel and returns focus to the bar.
  await page.evaluate("document.querySelector('.bar-main').focus(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await waitFor(async function () { return await page.evaluate("!document.getElementById('ab-panel')"); }, "Escape closes panel");
  assert.equal(await page.evaluate("document.activeElement.getAttribute('data-focus')"), "bar-main", "Escape returns focus to bar");
  console.log("PASS Escape closes panel and returns focus to bar");

  const key = async (key, code, modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"]) {
      await page.send("Input.dispatchKeyEvent", { type, key, windowsVirtualKeyCode: code, modifiers });
    }
  };
  const openQuick = async () => {
    await key("k", 75, 2);
    await focused("quick");
  };
  const typeQuick = (text) => page.send("Input.insertText", { text });
  await openQuick();
  await typeQuick("临时灵感");
  await page.evaluate("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}))");
  assert.equal(await page.evaluate("document.activeElement.dataset.focus"), "quick");
  await key("Enter", 13);
  const idle = await waitForState(s => s.tasks.length === 1, "quick capture when idle");
  assert.equal(idle.tasks[0].next, "");
  assert.equal(idle.activeId, idle.tasks[0].id);
  await waitFor(() => page.evaluate("!!document.querySelector('.quick-button')"), "quick closed");
  await click(".quick-button");
  await focused("quick");
  await key("Escape", 27);
  assert.equal(await page.evaluate("document.querySelector('.bar-main').ariaExpanded"), "false");
  await click(".bar-main");
  await click(".new-thread-btn");
  await focused("add-title");
  await typeQuick("只填一个标题");
  // Let SSE deliver a later snapshot before the form receives its creation response.
  await page.evaluate(`(() => {
    const originalFetch = window.fetch;
    window.fetch = async (...args) => {
      const response = await originalFetch(...args);
      if (args[0] === "/api/v1/tasks" && args[1]?.method === "POST") {
        window.fetch = originalFetch;
        await new Promise(resolve => { window.releaseCreation = resolve; });
      }
      return response;
    };
  })()`);
  await key("Enter", 13);
  const titleOnly = await waitForState(s => s.tasks.length === 2, "title-only form");
  assert.equal(titleOnly.activeId, idle.activeId);
  assert.equal(titleOnly.tasks[1].next, "");
  console.log("PASS Ctrl+K, IME, quick capture, Escape and title-only form");

  await api("POST", "/api/v1/reset", {});
  await waitFor(() => page.evaluate("!!document.querySelector('[data-card-id=ab-408]')"), "reset for search");
  await waitFor(() => page.evaluate("!!window.releaseCreation"), "creation response waiting");
  await page.evaluate("window.releaseCreation()");
  await waitFor(() => page.evaluate("!document.querySelector('.add-form')"), "creation response handled");
  assert.equal(await page.evaluate("document.querySelector('#current-title').value"), "RISC-V 五级流水线：补 forwarding 单测");
  console.log("PASS delayed creation response does not replace newer SSE state");
  await openQuick();
  await key("ArrowDown", 40);
  assert.equal(await page.evaluate("document.querySelector('[aria-selected=true]').dataset.id"), "ab-408");
  await key("ArrowUp", 38);
  assert.equal(await page.evaluate("document.querySelector('[aria-selected=true]').dataset.id"), "ab-panel");
  await captureWidget("quick");
  await typeQuick("408 lru");
  await api("PATCH", "/api/v1/tasks/ab-408", {next:"LRU 例题更新"});
  await waitFor(() => page.evaluate("document.querySelector('#quick-results').innerText.includes('例题更新')"), "SSE during search");
  assert.equal(await page.evaluate("document.activeElement.value"), "408 lru");
  await key("Enter", 13);
  await waitForState(s => s.activeId === "ab-408", "switch by query");
  await focused("title");
  await openQuick();
  await typeQuick("ViT");
  await key("Enter", 13, 2);
  const duplicate = await waitForState(s => s.tasks.length === 6, "force capture");
  assert.equal(duplicate.activeId, "ab-408");
  assert.equal(duplicate.tasks.at(-1).title, "ViT");
  await focused("pending-main-" + duplicate.tasks.at(-1).id);
  await openQuick();
  await click('[role=option][data-id="ab-os"]');
  await waitForState(s => s.activeId === "ab-os", "click search result");
  await focused("title");
  console.log("PASS arrow selection, SSE, multi-field search, switch, Ctrl+Enter and click");

  // General Ctrl+Z: one snapshot stack, no visible undo buttons.
  assert.equal(await page.evaluate("document.querySelectorAll('[data-action=undo-step], [data-action=undo-recent], .undo-notice').length"), 0, "no visible undo entry points");
  const beforeUndo = (await api("GET", "/api/v1/state")).state;
  await click("[data-action=\"begin-step\"]");
  await focused("step-next");
  await typeQuick("撤销前测试");
  await key("Enter", 13);
  await waitForState(s => s.tasks.find(t => t.id === "ab-os").next === "撤销前测试", "advance before undo");
  await sleep(160);
  await pressUndo();
  const afterAdvanceUndo = await waitForState(s => s.tasks.find(t => t.id === "ab-os").next === beforeUndo.tasks.find(t => t.id === "ab-os").next, "undo advance");
  assert.equal(afterAdvanceUndo.activeId, beforeUndo.activeId, "undo advance restores active");
  assert.deepEqual(afterAdvanceUndo.tasks, beforeUndo.tasks, "undo advance restores full tasks including history");
  assert.ok((await page.evaluate("document.querySelector('.foot-hint').textContent")).includes("已撤销"), "undo gives transient status feedback without a button");
  await sleep(140);

  await click(".thread-menu summary");
  await click("[data-action=\"complete\"]");
  await waitForState(s => s.tasks.find(t => t.id === "ab-os").done === true && s.activeId === null, "complete for undo");
  await sleep(160);
  await pressUndo();
  const afterCompleteUndo = await waitForState(s => s.tasks.find(t => t.id === "ab-os").done === false && s.activeId === "ab-os", "undo direct complete");
  assert.deepEqual(afterCompleteUndo.tasks, beforeUndo.tasks, "undo direct complete restores tasks");
  await sleep(140);

  // Several autosaves inside one focused field collapse to one undo step.
  const originalNext = beforeUndo.tasks.find(t => t.id === "ab-os").next;
  await setField(page, "#current-next", "第一段");
  await waitForState(s => s.tasks.find(t => t.id === "ab-os").next === "第一段", "first edit save");
  await setField(page, "#current-next", "第一段第二段");
  await waitForState(s => s.tasks.find(t => t.id === "ab-os").next === "第一段第二段", "second edit save");
  await sleep(140);
  await pressUndo();
  await waitForState(s => s.tasks.find(t => t.id === "ab-os").next === originalNext, "undo whole focused edit session");
  await sleep(160);
  assert.equal(await page.evaluate("document.activeElement.dataset.focus"), "next", "focus stays in edited field after undo");
  assert.equal(await page.evaluate("document.querySelector('#current-next').value"), originalNext, "field shows restored pre-edit text");

  await openQuick();
  await typeQuick("撤销速记测试");
  await key("Enter", 13);
  await waitForState(s => s.tasks.some(t => t.title === "撤销速记测试"), "quick capture for undo");
  await sleep(160);
  await pressUndo();
  const afterQuickUndo = await waitForState(s => !s.tasks.some(t => t.title === "撤销速记测试"), "undo quick capture");
  assert.equal(afterQuickUndo.tasks.length, beforeUndo.tasks.length, "undo quick capture restores task count");
  assert.equal(afterQuickUndo.activeId, beforeUndo.activeId, "undo quick capture restores active thread");
  await sleep(140);
  assert.equal(await page.evaluate("document.querySelectorAll('[data-action=undo-step], [data-action=undo-recent], .undo-notice').length"), 0, "still no undo buttons after operations");
  console.log("PASS Ctrl+Z undoes advance, direct completion, grouped field edit and quick capture with no buttons");

  // Reset and clear are ordinary state changes too: Ctrl+Z can bring the prior state back.
  await click("[data-action=\"reset-demo\"]");
  await waitForState(s => s.tasks.length === 5 && s.activeId === "ab-os", "reset for undo");
  await sleep(160);
  await pressUndo();
  const afterResetUndo = await waitForState(s => s.tasks.length === beforeUndo.tasks.length, "undo reset demo");
  assert.deepEqual(afterResetUndo.tasks, beforeUndo.tasks, "undo reset restores tasks");
  await sleep(140);
  await click("[data-action=\"clear-all\"]");
  await waitForState(s => s.tasks.length === 0, "clear for undo");
  await sleep(160);
  await pressUndo();
  const afterClearUndo = await waitForState(s => s.tasks.length === beforeUndo.tasks.length, "undo clear all");
  assert.deepEqual(afterClearUndo.tasks, beforeUndo.tasks, "undo clear restores tasks");
  assert.equal(afterClearUndo.activeId, beforeUndo.activeId, "undo clear restores active thread");
  await sleep(140);
  console.log("PASS Ctrl+Z also undoes reset demo and clear all");
  await click(".bar-main");

  // Stress the layout with the maximum allowed field lengths.
  await api("POST", "/api/v1/reset", {});
  await sleep(300);
  await page.evaluate("document.querySelector('.bar-main').click()");
  await sleep(260);
  await api("PATCH", "/api/v1/tasks/ab-os", {title:"测".repeat(120),module:"课".repeat(60),next:"n".repeat(500),stoppedAt:"笔".repeat(500)});
  await waitFor(() => page.evaluate("document.querySelector('#current-next').value.length === 500"), "long note received");
  for (const width of [640, 390]) {
    await page.resize(width, 840);
    assert.ok(await page.evaluate("['.panel','.current-top','.card--current','.panel-foot'].every(s=>{const el=document.querySelector(s); return el.scrollWidth<=el.clientWidth})"), "no horizontal spill at " + width);
    assert.ok(await page.evaluate("document.querySelector('#current-next').offsetHeight > 34 && document.querySelector('#current-next').offsetHeight <= 150"), "long note grows to its limit");
    await page.evaluate("document.querySelector('.bar-main').click()");
    assert.ok(await page.evaluate("['.bar-title','.bar-next-text'].every(s=>{const el=document.querySelector(s);return el.clientWidth>0 && el.scrollWidth>el.clientWidth && el.title===el.innerText})"), "truncated bar fields keep full text at " + width);
    await page.evaluate("document.querySelector('.bar-main').click()");
  }
  console.log("PASS long titles, modules and notes at 640px and 390px");
  assert.equal(page.errors.length, 0, "no browser errors after interaction: " + page.errors.join(" | "));
  console.log("ALL WIDGET UI CHECKS PASSED");
} catch (error) {
  console.error("WIDGET UI CHECK FAILED:", error && error.stack || error);
  console.error("browser errors:", page.errors);
  process.exitCode = 1;
} finally {
  await api("POST", "/api/v1/reset", {}).catch(() => {});
  await page.close().catch(() => {});
}
