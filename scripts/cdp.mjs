// Tiny Chrome DevTools Protocol client for local acceptance tests.
// No dependencies: Node 24 has fetch + WebSocket built in.
import fs from "node:fs/promises";

export const ORIGIN = "http://127.0.0.1:8766";
export const DEBUGGER_URL = "http://127.0.0.1:9334";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function openPage(options = {}) {
  const {
    url,
    width = 1440,
    height = 900,
    mobile = false,
    clearStorage = true
  } = options;

  const response = await fetch(`${DEBUGGER_URL}/json/new?about:blank`, {
    method: "PUT"
  });
  if (!response.ok) {
    throw new Error(`Cannot create page target: HTTP ${response.status}`);
  }
  const target = await response.json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);

  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let sequence = 0;
  const pending = new Map();
  const waiters = new Map();
  const errors = [];

  function emit(method, params) {
    const queue = waiters.get(method);
    if (queue && queue.length) {
      const waiter = queue.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(params);
    }
  }

  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));

    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(message.error.message));
      else entry.resolve(message.result);
      return;
    }

    if (message.method === "Runtime.exceptionThrown") {
      const details = message.params.exceptionDetails;
      errors.push(
        "exception: " +
          (details.exception?.description || details.text || "unknown exception")
      );
    } else if (message.method === "Log.entryAdded") {
      const entry = message.params.entry;
      if (entry.level === "error") errors.push("log: " + entry.text);
    } else if (message.method === "Runtime.consoleAPICalled") {
      if (message.params.type === "error") {
        errors.push(
          "console.error: " +
            message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" ")
        );
      }
    }

    emit(message.method, message.params);
  });

  function send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function waitForEvent(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const queue = waiters.get(method) || [];
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      queue.push({ resolve, reject, timer });
      waiters.set(method, queue);
    });
  }

  async function evaluate(expression) {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      throw new Error(
        "evaluate failed: " +
          (result.exceptionDetails.exception?.description ||
            result.exceptionDetails.text)
      );
    }
    return result.result.value;
  }

  async function screenshot(path, options = {}) {
    const params = { format: "png", captureBeyondViewport: false };
    if (options.clip) params.clip = { scale: 1, ...options.clip };
    if (options.fullPage) {
      const metrics = await send("Page.getLayoutMetrics");
      const size = metrics.cssContentSize;
      params.captureBeyondViewport = true;
      params.clip = {
        x: 0,
        y: 0,
        width: Math.max(1, Math.ceil(size.width)),
        height: Math.max(1, Math.ceil(size.height)),
        scale: 1
      };
    }
    const result = await send("Page.captureScreenshot", params);
    await fs.writeFile(path, Buffer.from(result.data, "base64"));
  }

  async function resize(nextWidth, nextHeight, isMobile = false) {
    await send("Emulation.setDeviceMetricsOverride", {
      width: nextWidth,
      height: nextHeight,
      deviceScaleFactor: 1,
      mobile: isMobile
    });
    await sleep(150);
  }

  async function close() {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    try {
      await fetch(`${DEBUGGER_URL}/json/close/${target.id}`);
    } catch {
      /* page target may already be gone */
    }
  }

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Log.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 1,
    mobile
  });

  if (clearStorage) {
    await send("Storage.clearDataForOrigin", {
      origin: ORIGIN,
      storageTypes: "all"
    });
  }

  const loaded = waitForEvent("Page.loadEventFired");
  await send("Page.navigate", { url });
  await loaded;
  await sleep(150);

  return {
    send,
    evaluate,
    screenshot,
    resize,
    close,
    errors,
    waitForEvent,
    sleep
  };
}

export function assert(condition, message) {
  if (!condition) throw new Error("ASSERT: " + message);
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(
      `ASSERT: ${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`
    );
  }
}
