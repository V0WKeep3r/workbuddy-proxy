const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("wb", {
  getState: () => ipcRenderer.invoke("wb:getState"),
  saveConfig: (cfg) => ipcRenderer.invoke("wb:saveConfig", cfg),
  startProxy: () => ipcRenderer.invoke("wb:startProxy"),
  stopProxy: () => ipcRenderer.invoke("wb:stopProxy"),
  openLogs: () => ipcRenderer.invoke("wb:openLogs"),
  listModels: (force) => ipcRenderer.invoke("wb:listModels", force),
  onLog: (cb) => ipcRenderer.on("proxy-log", (_e, line) => cb(line)),
  onState: (cb) => ipcRenderer.on("state-changed", (_e, state) => cb(state)),
});
