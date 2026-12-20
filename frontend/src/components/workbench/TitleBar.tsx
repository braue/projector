// The title bar, VS Code-style: the window's drag handle, drawn by the page.
//
//   [☰] [Project ▾]        [ 🔍 Search files and commands   Ctrl P ]   [● 1 running]   ─ □ ✕
//
// Left: the application menu (desktop only — a hidden title bar has no menu
// bar) and the project switcher. Centre: the command center, which opens the
// palette on the project's files. It says what it does, not the project's
// name: the switcher beside it already shows that. Right: what the app is
// doing — "Reconnecting…" while the backend is away, and the tasks button
// (TasksPopover: AcRTAC downloads and imports, tool runs, uploads; always
// there, "No tasks" when idle) — then the OS's own window controls, which the
// overlay draws over the space reserved for them (env(titlebar-area-*) in the
// CSS). On macOS the traffic lights sit at the left instead.
//
// There is no status bar: these were its only live items.

import { platform, shell } from '../../lib/shell'
import { AlertIcon, MenuIcon, SearchIcon } from './icons'

export function TitleBar({
  switcher,
  project,
  connected = true,
  tasks = null,
  onOpenPalette,
}: {
  switcher: React.ReactNode
  project: string | null
  connected?: boolean
  /** The tasks button and its list (TasksPopover). */
  tasks?: React.ReactNode
  onOpenPalette: () => void
}) {
  return (
    <header className={`titlebar platform-${platform}`}>
      <div className="titlebar-left">
        {shell && platform !== 'mac' && (
          <button
            className="titlebar-button"
            title="Application menu"
            aria-label="Application menu"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              shell?.showAppMenu(rect.left, rect.bottom)
            }}
          >
            <MenuIcon />
          </button>
        )}
        {switcher}
      </div>
      <div className="titlebar-center">
        <button className="command-center" onClick={onOpenPalette} title="Go to file, run a command (Ctrl+P, Ctrl+Shift+P)">
          <SearchIcon size={14} />
          <span className="command-center-label">
            {project ? 'Search files and commands' : 'Search commands'}
          </span>
          <span className="command-center-keys" aria-hidden>
            <kbd>{platform === 'mac' ? '⌘' : 'Ctrl'}</kbd>
            <kbd>P</kbd>
          </span>
        </button>
      </div>
      <div className="titlebar-right" role="status">
        {!connected && (
          <span className="titlebar-pill offline">
            <AlertIcon size={13} /> Reconnecting…
          </span>
        )}
        {tasks}
      </div>
    </header>
  )
}
