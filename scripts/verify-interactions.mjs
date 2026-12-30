/**
 * Interaction checks that need pointer/drag events rather than plain clicks:
 *   - long-press moves the window; short press still toggles the bar
 *   - clickable icon buttons do not start a window drag
 *   - cards drag between 正在做 / 待做 / 已完成 using their grips
 *
 * Uses an isolated backend. Injects a fake window bridge (resize is a no-op,
 * drag start/end are recorded) so the window-drag path can be verified in
 * headless Chrome. Real Electron was additionally checked for the bridge and
 * drag log; see docs/桌面悬浮窗设计.md.
 */
import assert from "node:assert/strict";
import { openPage, sleep } from "./cdp.mjs";

const BASE = process.env.ATTENTION_BAR_VERIFY_BASE || "http://127.0.0.1:47822";
assert.equal(BASE, "http://127.0.0.1:47822", "Interaction tests require the isolated server");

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

async function mouse(page, type, point) {
  await page.send("Input.dispatchMouseEvent", {
    type: type,
    x: point.x,
    y: point.y,
    button: "left",
    clickCount: type === "mousePressed" ? 1 : 0
  });
}

async function centerOf(page, selector) {
  return page.evaluate(`(function(){
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
}

async function pressUndo(page) {
  for (const type of ["keyDown", "keyUp"]) {
    await page.send("Input.dispatchKeyEvent", { type, key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 });
  }
  await sleep(160);
}

async function dragStart(page, id) {
  const info = await page.evaluate(`(function(){
    const grip = document.querySelector('[data-card-id="${id}"] [data-drag-handle]');
    if (!grip) return { ok: false, reason: "no grip" };
    window.__dragData = new DataTransfer();
    grip.dispatchEvent(new DragEvent("dragstart", { bubbles: true, cancelable: true, dataTransfer: window.__dragData }));
    return { ok: true, dragging: document.body.classList.contains("is-dragging-card"), dragged: Boolean(document.querySelector('.is-dragged')) };
  })()`);
  assert.equal(info.ok, true, "drag start " + id);
  assert.equal(info.dragging, true, "body has is-dragging-card");
  assert.equal(info.dragged, true, "source card has is-dragged");
  await sleep(80);
}

async function dragOver(page, zone) {
  const info = await page.evaluate(`(function(){
    const zone = document.querySelector('[data-drop-zone="${zone}"]');
    if (!zone) return { ok: false, reason: "no zone" };
    zone.dispatchEvent(new DragEvent("dragenter", { bubbles: true, cancelable: true, dataTransfer: window.__dragData }));
    zone.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: window.__dragData }));
    const hint = zone.querySelector(".drop-hint");
    return { ok: true, target: zone.classList.contains("is-drop-target"), hint: hint ? getComputedStyle(hint).display : "none" };
  })()`);
  assert.equal(info.ok, true, "drop zone exists: " + zone);
  assert.equal(info.target, true, "drop zone highlighted: " + zone);
  assert.notEqual(info.hint, "none", "drop hint is visible while dragging: " + zone);
}

async function dragDrop(page, zone) {
  await page.evaluate(`(function(){
    const zone = document.querySelector('[data-drop-zone="${zone}"]');
    const grip = document.querySelector('.is-dragged [data-drag-handle]');
    zone.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: window.__dragData }));
    if (grip) grip.dispatchEvent(new DragEvent("dragend", { bubbles: true, dataTransfer: window.__dragData }));
  })()`);
}

const page = await openPage({ url: BASE + "/", width: 640, height: 900 });
try {
  await api("POST", "/api/v1/reset", {});
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: "window.__mockCalls=[]; window.attentionWindow={setWidth(width){window.__width=width;},resize:function(height){window.__height=height;},hide:function(){window.__mockCalls.push('hide');},startDrag:function(){window.__mockCalls.push('startDrag');},endDrag:function(){window.__mockCalls.push('endDrag');}};"
  });
  const loaded = page.waitForEvent("Page.loadEventFired");
  await page.evaluate("location.reload()");
  await loaded;
  await waitFor(async function () { return await page.evaluate("Boolean(document.querySelector('.bar-main[aria-expanded]'))"); }, "mock page render");
  await sleep(400);
  assert.equal(await page.evaluate("Boolean(window.attentionWindow && window.__mockCalls)"), true, "fake window bridge is installed");

  const grip = await centerOf(page, "#width-grip");
  await mouse(page, "mousePressed", grip);
  const narrower = { x: grip.x - 60, y: grip.y };
  await page.send("Input.dispatchMouseEvent", {type: "mouseMoved", button: "left", buttons: 1, ...narrower});
  await mouse(page, "mouseReleased", narrower);
  assert.equal(await page.evaluate("window.__width"), 580);
  assert.deepEqual(await page.evaluate("window.__mockCalls"), []);
  await page.evaluate("document.querySelector('#width-grip').focus()");
  for (const [key, width] of [["ArrowRight", 656], ["ArrowLeft", 624], ["Home", 640]]) {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key });
    assert.equal(await page.evaluate("window.__width"), width);
  }
  console.log("PASS width grip and keyboard resizing do not start window dragging");

  // --- long press on the clickable bar: starts window drag, suppresses toggle ---
  const barPoint = await centerOf(page, ".bar-main");
  assert.ok(barPoint, "bar center");
  await mouse(page, "mousePressed", barPoint);
  await sleep(330);
  assert.equal(await page.evaluate("window.__mockCalls.includes('startDrag')"), true, "long press starts window drag");
  assert.equal(await page.evaluate("document.body.classList.contains('is-window-dragging')"), true, "dragging class while held");
  await mouse(page, "mouseReleased", barPoint);
  await sleep(180);
  assert.equal(await page.evaluate("window.__mockCalls.includes('endDrag')"), true, "release ends window drag");
  assert.equal(await page.evaluate("document.body.classList.contains('is-window-dragging')"), false, "dragging class removed");
  assert.equal(await page.evaluate("document.querySelector('.bar-main').getAttribute('aria-expanded')"), "false", "long press does NOT toggle the bar");
  console.log("PASS long press on clickable bar starts/stops window drag and suppresses click");

  // A short click still toggles the bar.
  await mouse(page, "mousePressed", barPoint);
  await sleep(45);
  await mouse(page, "mouseReleased", barPoint);
  await waitFor(async function () { return await page.evaluate("Boolean(document.getElementById('ab-panel'))"); }, "short click opens");
  await sleep(260);
  assert.equal(await page.evaluate("document.querySelector('.bar-main').getAttribute('aria-expanded')"), "true", "short click opens the bar");
  console.log("PASS short click still toggles the panel");

  const panelHeight = await page.evaluate("window.__height");
  await page.evaluate("document.querySelector('.done-summary').click()");
  await waitFor(() => page.evaluate("window.__height > " + panelHeight), "window grows with done details");
  assert.equal(await page.evaluate("window.__height"), await page.evaluate("Math.ceil(document.querySelector('#app').getBoundingClientRect().height)"));
  await page.evaluate("document.querySelector('.done-summary').click()");
  await waitFor(() => page.evaluate("window.__height === " + panelHeight), "window shrinks with done details");
  console.log("PASS native details toggle resizes the window in both directions");

  // Long press on the non-interactive panel heading also drags the window.
  const before = await page.evaluate("window.__mockCalls.length");
  const startDragsBefore = await page.evaluate("window.__mockCalls.filter(function(c){return c==='startDrag';}).length");
  const headingPoint = await centerOf(page, ".lane--pending .lane-head");
  await mouse(page, "mousePressed", headingPoint);
  await sleep(320);
  const dragCount = await page.evaluate("window.__mockCalls.filter(function(c){return c==='startDrag';}).length");
  await mouse(page, "mouseReleased", headingPoint);
  await sleep(120);
  assert.equal(dragCount, startDragsBefore + 1, "panel heading long press starts window drag");
  assert.equal(await page.evaluate("document.querySelector('.bar-main').getAttribute('aria-expanded')"), "true", "panel stays open after dragging from heading");
  assert.equal(await page.evaluate("window.__mockCalls.length") > before, true);
  console.log("PASS long press on panel background drags the window without clicking");

  // A clickable icon button (chevron) must NOT start a window drag; long press falls through to its click.
  const chevronPoint = await centerOf(page, ".chevron-btn");
  await mouse(page, "mousePressed", chevronPoint);
  await sleep(300);
  assert.equal(await page.evaluate("window.__mockCalls.filter(function(c){return c==='startDrag';}).length"), dragCount, "icon button long press does not begin drag");
  await mouse(page, "mouseReleased", chevronPoint);
  await sleep(220);
  assert.equal(await page.evaluate("Boolean(document.getElementById('ab-panel'))"), false, "long press on the chevron still performs its click");
  console.log("PASS long press on an icon button is click, not window drag");

  // Reopen for the card drag checks.
  await page.evaluate("document.querySelector('.bar-main').click()");
  await waitFor(async function () { return await page.evaluate("Boolean(document.getElementById('ab-panel'))"); }, "reopen");
  await sleep(260);

  // --- drag pending -> active ---
  await dragStart(page, "ab-408");
  await dragOver(page, "active");
  await page.evaluate("document.querySelector('.lane--active').scrollIntoView({ block: 'start' })");
  await sleep(120);
  await page.evaluate("document.documentElement.style.background='#f4f4f6'");
  await page.screenshot("screenshots/widget-v6-dragging.png");
  await page.evaluate("document.documentElement.style.background=''");
  await dragDrop(page, "active");
  await waitForState((s) => s.activeId === "ab-408", "drop pending onto active");
  await sleep(240);
  assert.equal(await page.evaluate("document.querySelector('#current-title').value"), "操作系统：页面置换", "dropped card became current");
  assert.equal(await page.evaluate("document.body.classList.contains('is-dragging-card')"), false, "drag classes cleaned after drop");
  console.log("PASS drag a 待做 card to 正在做");

  // --- drag active -> pending ---
  await dragStart(page, "ab-408");
  await dragOver(page, "pending");
  await dragDrop(page, "pending");
  await waitForState((s) => s.activeId === null && s.tasks.find((t) => t.id === "ab-408").done === false, "drop active onto pending");
  await sleep(240);
  assert.ok((await page.evaluate("document.getElementById('app').innerText")).includes("暂无当前线程"));
  console.log("PASS drag the 正在做 card back to 待做");

  // --- drag pending -> active again, then active -> done ---
  await dragStart(page, "ab-panel");
  await dragOver(page, "active");
  await dragDrop(page, "active");
  await waitForState((s) => s.activeId === "ab-panel", "activate by drag");
  await sleep(220);
  await dragStart(page, "ab-panel");
  await dragOver(page, "done");
  await dragDrop(page, "done");
  await waitForState((s) => s.activeId === null && s.tasks.find((t) => t.id === "ab-panel").done === true, "drag active to done");
  await sleep(240);
  assert.equal(await page.evaluate("document.querySelectorAll('.card--done').length >= 2"), true, "done card exists after drop");
  console.log("PASS drag a card to 已完成");

  // Open completed, drag a done card back to pending.
  await page.evaluate("document.querySelector('.done-summary').click()");
  await sleep(160);
  await dragStart(page, "ab-panel");
  await dragOver(page, "pending");
  await dragDrop(page, "pending");
  await waitForState((s) => s.tasks.find((t) => t.id === "ab-panel").done === false, "drag done to pending");
  await sleep(240);
  assert.equal(await page.evaluate("Boolean(document.querySelector('.card--pending [data-focus=\"pending-main-ab-panel\"]'))"), true, "done card restored to pending by drag");
  console.log("PASS drag a 已完成 card back to 待做");

  // done -> active performs two API calls; both share one undo group.
  await dragStart(page, "ab-done");
  await dragOver(page, "active");
  await dragDrop(page, "active");
  await waitForState((s) => s.activeId === "ab-done" && s.tasks.find((t) => t.id === "ab-done").done === false, "drag done onto active");
  await sleep(180);
  await pressUndo(page);
  const compositeUndo = await waitForState((s) => s.activeId === null && s.tasks.find((t) => t.id === "ab-done").done === true, "undo composite done to active");
  assert.equal(compositeUndo.activeId, null, "undoing done-to-active restores the previous idle current");
  console.log("PASS Ctrl+Z undoes a two-call done→正在做 drag as one step");

  await dragStart(page, "ab-panel");
  await dragOver(page, "done");
  await dragDrop(page, "done");
  await waitForState((s) => s.tasks.find((t) => t.id === "ab-panel").done === true, "drag pending to done");
  await sleep(160);
  await pressUndo(page);
  await waitForState((s) => !s.tasks.find((t) => t.id === "ab-panel").done && !s.activeId, "undo pending to done");
  assert.equal(await page.evaluate("Boolean(document.querySelector('[data-action=undo-recent], [data-action=undo-step], .undo-notice'))"), false, "no visible undo buttons");
  console.log("PASS Ctrl+Z undoes a dragged completion back to pending");

  await page.evaluate("window.confirm = function(){return true;}");
  await api("POST", "/api/v1/reset", {});
  await sleep(250);
  console.log("ALL INTERACTION CHECKS PASSED");
} catch (error) {
  console.error("INTERACTION CHECK FAILED:", error && error.stack || error);
  console.error("browser errors:", page.errors);
  process.exitCode = 1;
} finally {
  await api("POST", "/api/v1/reset", {}).catch(() => {});
  await page.close().catch(() => {});
}
