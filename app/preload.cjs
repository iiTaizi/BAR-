// Small, explicit bridge: the widget cannot access Node or Electron directly.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("attentionWindow", {
  onQuick(callback) {
    ipcRenderer.on("attention:quick", (_event, fromTray) => callback(fromTray));
  },
  onShortcutStatus(callback) {
    ipcRenderer.on("attention:shortcut-status", (_event, registered) => callback(registered));
  },
  resize: function (height) {
    if (typeof height === "number" && Number.isFinite(height)) ipcRenderer.send("attention:resize", Math.round(height));
  },
  setWidth(width) {
    if (Number.isFinite(width)) ipcRenderer.send("attention:width", width);
  },
  hide: function () {
    ipcRenderer.send("attention:hide");
  },
  startDrag: function () {
    ipcRenderer.send("attention:drag-start");
  },
  endDrag: function () {
    ipcRenderer.send("attention:drag-end");
  }
});
