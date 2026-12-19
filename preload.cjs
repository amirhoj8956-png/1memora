const {
  contextBridge,
  ipcRenderer
} = require("electron");

contextBridge.exposeInMainWorld("memora", {
  load: () =>
    ipcRenderer.invoke("load"),

  save: data =>
    ipcRenderer.invoke("save", data),

  schedule: (card, algorithm) =>
    ipcRenderer.invoke("schedule", card, algorithm),

  parseImport: text =>
    ipcRenderer.invoke("parse-import", text),

  exportFile: (content, name) =>
    ipcRenderer.invoke("export", content, name),

  speak: text =>
    ipcRenderer.invoke("speak", text),

  hide: () =>
    ipcRenderer.invoke("hide"),

  backup: () =>
    ipcRenderer.invoke("backup"),

  restore: () =>
    ipcRenderer.invoke("restore"),

  onVoiceError: callback => {
    ipcRenderer.on(
      "voice-error",
      (_, message) => callback(message)
    );
  }
});
