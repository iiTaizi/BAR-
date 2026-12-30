/**
 * Backend lifecycle helpers shared by the CLI and Electron main process.
 * They ensure the loopback backend is running and auto-start it detached.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { APP_ID, DEFAULT_PORT, VERSION } from "./server.mjs";

export { APP_ID, DEFAULT_PORT, VERSION };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, "..");
export const DATA_DIR = process.env.ATTENTION_BAR_DATA_DIR
  ? path.resolve(process.env.ATTENTION_BAR_DATA_DIR)
  : path.join(PROJECT_ROOT, "data");
export const RUNTIME_FILE = path.join(DATA_DIR, "runtime.json");
export const SERVER_SCRIPT = path.join(HERE, "server.mjs");

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function parsePort(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number < 65536 ? number : null;
}

export function readRuntime(dataDir) {
  const file = path.join(path.resolve(dataDir || DATA_DIR), "runtime.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (error) {
    return null;
  }
}

export function preferredPort(dataDir) {
  const envPort = parsePort(process.env.ATTENTION_BAR_PORT);
  if (envPort) return envPort;
  const runtime = readRuntime(dataDir);
  const runtimePort = runtime ? parsePort(runtime.port) : null;
  return runtimePort || DEFAULT_PORT;
}

export function baseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

export async function probeHealth(port, timeoutMs = 700) {
  if (!parsePort(port)) return null;
  try {
    const response = await fetch(baseUrl(port) + "/api/v1/health", {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json" }
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (!payload || payload.app !== APP_ID || payload.ok !== true) return null;
    return payload;
  } catch (error) {
    return null;
  }
}

/**
 * Return connection info for a healthy backend, starting one detached if
 * needed. The backend outlives the caller so data and API stay available.
 */
export async function ensureBackend(options) {
  const opts = options || {};
  const dataDir = path.resolve(opts.dataDir || DATA_DIR);
  const port = opts.port ? parsePort(opts.port) : preferredPort(dataDir);
  if (!port) throw new Error("ATTENTION_BAR_PORT is not a valid port.");

  let health = await probeHealth(port);
  if (health) {
    return { baseUrl: baseUrl(port), port: port, pid: health.pid, version: health.version, started: false, dataDir: dataDir };
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const logFile = path.join(dataDir, "backend.log");
  const logFd = fs.openSync(logFile, "a");
  const env = {
    ...process.env,
    ATTENTION_BAR_PORT: String(port),
    ATTENTION_BAR_DATA_DIR: dataDir
  };
  let command = process.env.ATTENTION_BAR_NODE || process.execPath;
  if (process.versions && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";

  try {
    const child = spawn(command, [SERVER_SCRIPT], {
      cwd: PROJECT_ROOT,
      env: env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true
    });
    child.unref();
  } finally {
    try { fs.closeSync(logFd); } catch (ignored) {}
  }

  const deadline = Date.now() + (opts.timeoutMs || 7000);
  while (Date.now() < deadline) {
    await sleep(130);
    health = await probeHealth(port);
    if (health) {
      return { baseUrl: baseUrl(port), port: port, pid: health.pid, version: health.version, started: true, dataDir: dataDir };
    }
  }
  throw new Error(`The local backend did not become healthy on 127.0.0.1:${port}. See ${logFile}.`);
}

export async function backendStatus(options) {
  const opts = options || {};
  const dataDir = path.resolve(opts.dataDir || DATA_DIR);
  const port = opts.port ? parsePort(opts.port) : preferredPort(dataDir);
  const health = await probeHealth(port);
  return health ? { running: true, port: port, baseUrl: baseUrl(port), health: health, dataDir: dataDir } : { running: false, port: port, baseUrl: baseUrl(port), dataDir: dataDir };
}

/**
 * Ask the backend to exit. Called only by an explicit CLI/tray action; the
 * persisted state file is left untouched and is reloaded on next start.
 */
export async function stopBackend(options) {
  const opts = options || {};
  const dataDir = path.resolve(opts.dataDir || DATA_DIR);
  const port = opts.port ? parsePort(opts.port) : preferredPort(dataDir);
  if (!port) return { stopped: false, reason: "invalid-port" };
  let health = await probeHealth(port);
  if (!health) return { stopped: false, reason: "not-running", port: port };
  const pid = health.pid;
  try {
    await fetch(baseUrl(port) + "/api/v1/shutdown", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(1500)
    });
  } catch (error) {
    /* The response connection may close while the server is going down. */
  }
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    await sleep(150);
    health = await probeHealth(port, 300);
    if (!health) return { stopped: true, port: port, pid: pid };
  }
  if (pid) {
    try { process.kill(pid, "SIGTERM"); } catch (error) {}
  }
  await sleep(400);
  health = await probeHealth(port, 300);
  return health ? { stopped: false, reason: "still-running", port: port, pid: pid } : { stopped: true, port: port, pid: pid };
}
