// Run with Node on Windows. Only send the global key if this test owns it.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const require = createRequire(import.meta.url);
assert.equal(process.platform, "win32");

async function waitFor(check, label) {
  const deadline = Date.now() + 7000;
  do {
    const value = await check();
    if (value) return value;
    await sleep(75);
  } while (Date.now() < deadline);
  throw new Error("Timed out waiting for " + label);
}

if (!process.versions.electron) {
  const dataDir = mkdtempSync(join(tmpdir(), "attention-quick-"));
  const env = { ...process.env, ATTENTION_BAR_DATA_DIR: dataDir, ATTENTION_BAR_PORT: "47822" };
  delete env.ELECTRON_RUN_AS_NODE;
  const binary = fileURLToPath(new URL("../node_modules/electron/dist/electron.exe", import.meta.url));
  const child = spawn(binary, [fileURLToPath(import.meta.url), "--user-data-dir=" + join(dataDir, "profile")],
    { env, stdio: "inherit", windowsHide: true });
  process.exitCode = await new Promise(resolve => child.once("exit", code => resolve(code ?? 1)));
} else {
  // Electron waits for this entry module to finish before emitting ready.
  void verifyDesktop();
}

async function verifyDesktop() {
  const { app, BrowserWindow, globalShortcut } = require("electron");
  let runtime;
  let failed = false;
  try {
    const { startServer } = await import("../backend/server.mjs");
    assert.equal(process.env.ATTENTION_BAR_PORT, "47822");
    assert.ok(process.env.ATTENTION_BAR_DATA_DIR);
    runtime = await startServer({ port: 47822 });
    await import("../app/main.mjs");
    await waitFor(() => app.isReady(), "Electron ready");
    const win = await waitFor(() => BrowserWindow.getAllWindows()[0], "Electron window");
    const view = win.webContents;
    const evaluate = code => view.executeJavaScript(code);
    await waitFor(() => win.isVisible() && !view.isLoading() && evaluate("!!document.querySelector('.quick-button')"), "widget");
    assert.equal(view.getURL(), runtime.url + "/");
    assert.ok(globalShortcut.isRegistered("Ctrl+Alt+K"), "Ctrl+Alt+K is unavailable");
    await evaluate("document.querySelector('[data-action=hide-window]').click()");
    await waitFor(() => !win.isVisible(), "tray hide");
    execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "(New-Object -ComObject WScript.Shell).SendKeys('^%k')"], { windowsHide: true, timeout: 5000 });
    await waitFor(() => win.isVisible() && evaluate("document.activeElement.dataset.focus === 'quick'"), "global shortcut");
    console.log("PASS global Ctrl+Alt+K restored the tray window and focused quick search");
    view.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
    view.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
    await waitFor(() => !win.isVisible(), "Escape returns to tray");
    console.log("PASS Escape returned to tray");
    win.show();
    await evaluate("document.querySelector('.quick-button').click()");
    await view.insertText("快速记录验收");
    view.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
    view.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
    await waitFor(() => evaluate("document.querySelector('.bar-count')?.textContent === '已记入待做'"), "capture confirmation");
    const state = runtime.store.snapshot();
    assert.equal(state.tasks.at(-1).title, "快速记录验收");
    assert.equal(state.activeId, "ab-os");
    console.log("PASS quick capture from collapsed bar kept the active task");
  } catch (error) {
    console.error(error);
    failed = true;
  } finally {
    await runtime?.close();
    if (failed) app.exit(1);
    else app.quit();
  }
}
