// Run with Node. Requires a separate test server on port 47822.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
if (!process.versions.electron) {
  const dir = mkdtempSync(join(tmpdir(), "bar-width-"));
  const env = { ...process.env, ATTENTION_BAR_PORT: "47822", ATTENTION_BAR_DATA_DIR: dir };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_OVERRIDE_DIST_PATH;
  const electronDir = dirname(require.resolve("electron/package.json"));
  const binary = join(electronDir, "dist", readFileSync(join(electronDir, "path.txt"), "utf8").trim());
  const url = "http://127.0.0.1:47822/api/v1/health";
  assert.equal((await (await fetch(url)).json()).app, "attention-bar");
  for (const phase of ["save", "restore"]) {
    const child = spawnSync(binary, [
      fileURLToPath(import.meta.url), phase, "--user-data-dir=" + join(dir, "profile")
    ], { env, stdio: "inherit", windowsHide: true, timeout: 20000 });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  }
} else {
  const { app, BrowserWindow } = require("electron");
  assert.equal(process.env.ATTENTION_BAR_PORT, "47822");
  assert.ok(process.env.ATTENTION_BAR_DATA_DIR);
  app.on("browser-window-created", (_, win) => win.once("show", () => win.hide()));
  await import("../app/main.mjs");
  verify().then(() => app.quit(), error => { console.error(error); app.exit(1); });

  async function verify() {
    await app.whenReady();
    await until(() => BrowserWindow.getAllWindows().length, "window creation");
    const win = BrowserWindow.getAllWindows()[0];
    const run = input => win.webContents.executeJavaScript(input);
    await until(() => !win.webContents.isLoading() && win.webContents.getURL() === "http://127.0.0.1:47822/" &&
      run("!!document.querySelector('.quick-button')"), "widget ready");
    const width = value => until(() => win.getBounds().width === value, "width " + value);
    if (process.argv.includes("restore")) {
      await width(512);
      await run("document.querySelector('#width-grip').dispatchEvent(new MouseEvent('dblclick'))");
      await width(640);
      console.log("PASS restored width after restart and reset by double click");
      return;
    }
    await width(640);
    await run("window.attentionWindow.setWidth(512)");
    await width(512);
    await run("document.querySelector('.bar-main').click()");
    await until(() => win.getBounds().height > 100, "expanded");
    assert.equal(win.getBounds().width, 512);
    await run("document.querySelector('.bar-main').click()");
    await until(() => win.getBounds().height <= 65, "collapsed");
    assert.equal(win.getBounds().width, 512);
    console.log("PASS width stays fixed across expand and collapse");
  }
}

async function until(check, label) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(60);
  }
  throw Error("Timed out waiting for " + label);
}
