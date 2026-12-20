// The window's one bridge into the desktop shell. The renderer is a plain web
// page (no Node, sandboxed); this hands it the three things a frameless
// window needs from Electron and nothing else:
//
//   - which platform it is on (where the window controls sit),
//   - re-tinting the native window-controls overlay when the theme flips,
//   - popping the application menu (File / View / Help) from the title bar's
//     menu button, since a hidden title bar has no menu bar of its own.
//
// Sandboxed preloads must be CommonJS, hence .cjs beside main.js's ESM.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('projectorShell', {
  platform: process.platform,
  setTitleBarColors: (colors) => ipcRenderer.send('shell:titlebar-colors', colors),
  showAppMenu: (x, y) => ipcRenderer.send('shell:app-menu', { x, y }),
});
