#!/usr/bin/env node
/**
 * Small launcher for the Electron window.
 *
 * Why this exists: coding environments such as DSH set
 * ELECTRON_RUN_AS_NODE=1 globally. That makes electron.exe behave like plain
 * Node and hides Electron APIs. We clear that variable for the GUI process and
 * invoke the binary that is already installed in this project.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ELECTRON_DIR = path.join(ROOT, "node_modules", "electron");
const foreground = process.argv.includes("--foreground");

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

let executableName = "electron.exe";
try {
  const fromPackage = fs.readFileSync(path.join(ELECTRON_DIR, "path.txt"), "utf8").trim();
  if (fromPackage) executableName = fromPackage;
} catch (error) { /* fall back to the Windows executable name */ }
const executable = path.join(ELECTRON_DIR, "dist", executableName);
if (!fs.existsSync(executable)) {
  fail("Electron 尚未安装完整。请在项目目录运行：npm install");
  process.exit(1);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.ELECTRON_OVERRIDE_DIST_PATH;

const args = [path.join(ROOT, "app", "main.mjs"), ...process.argv.slice(2).filter((arg) => arg !== "--foreground")];
const child = spawn(executable, args, {
  cwd: ROOT,
  env: env,
  detached: !foreground,
  stdio: foreground ? "inherit" : "ignore",
  windowsHide: false
});
if (!foreground) {
  child.unref();
  console.log("一线 · 注意力条已启动（独立悬浮窗；后端会自动在后台运行）。");
} else {
  child.on("exit", function (code) { process.exitCode = code === null ? 1 : code; });
}
