// The desktop shell, when there is one (electron/preload.cjs). In the dev
// server's browser tab there is none: the title bar then simply has no
// window controls beside it and no menu button.

interface ProjectorShell {
  platform: string
  setTitleBarColors: (colors: { color: string; symbolColor: string }) => void
  showAppMenu: (x: number, y: number) => void
}

declare global {
  interface Window {
    projectorShell?: ProjectorShell
  }
}

export const shell: ProjectorShell | null = window.projectorShell ?? null

/** 'mac' puts the window controls at the left of the title bar. */
export const platform: 'mac' | 'win' | 'linux' | 'web' = !shell
  ? 'web'
  : shell.platform === 'darwin'
    ? 'mac'
    : shell.platform === 'win32'
      ? 'win'
      : 'linux'

/** The OS the page runs on, shell or not (the dev server's tab has no
 *  shell): picks the UI face, since only a Mac and Windows ship one worth
 *  using. Read from the shell when there is one, else the browser. */
export const os: 'mac' | 'win' | 'other' = platform === 'mac' || platform === 'win'
  ? platform
  : platform === 'linux'
    ? 'other'
    : /Mac/i.test(navigator.platform)
      ? 'mac'
      : /Win/i.test(navigator.platform)
        ? 'win'
        : 'other'

/** A CSS colour token as #rrggbb (the overlay accepts nothing else). */
function tokenHex(name: string): string | null {
  const probe = document.createElement('span')
  probe.style.color = `var(${name})`
  document.body.appendChild(probe)
  const rgb = getComputedStyle(probe).color
  probe.remove()
  const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb)
  if (!m) return null
  return `#${m.slice(1, 4).map((n) => Number(n).toString(16).padStart(2, '0')).join('')}`
}

/** Tint the OS window controls to the title bar's colours. Called at start
 *  and on every theme flip. */
export function syncTitleBarColors() {
  if (!shell) return
  const color = tokenHex('--chrome')
  const symbolColor = tokenHex('--chrome-ink')
  if (color && symbolColor) shell.setTitleBarColors({ color, symbolColor })
}
