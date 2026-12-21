// The welcome window's only two buttons: move Forge AI into Applications, or not now.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("welcome", {
  move: () => ipcRenderer.send("welcome:choice", { move: true }),
  later: (never) => ipcRenderer.send("welcome:choice", { move: false, never: Boolean(never) }),
});
