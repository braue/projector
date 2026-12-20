// The activity bar: one icon per place in the app, down the left edge. The
// Explorer is the project (its tree and open editors); the rest are the
// machine-global panes, which take the editor area over while they are up.
// Clicking the Explorer while it is already showing folds the sidebar away,
// as in VS Code. Copilot (the agent) wears a status light: a spinning ring
// while it works, amber when it is waiting for an approval, and a dot when a
// turn finished while you were elsewhere (red if it ended in an error). The
// explorer toggle (Ctrl+B) and the theme switch sit at the foot, where an IDE
// keeps its settings.

import type { AgentLight } from '../../lib/agent'
import { useTheme, toggleTheme } from '../../lib/theme'
import { BookIcon, FilesIcon, MoonIcon, NetworkIcon, SidebarIcon, SparkleIcon, SunIcon, TodoIcon, WrenchIcon } from './icons'

export type Pane = 'project' | 'agent' | 'todo' | 'test' | 'tools' | 'atlas'

const ITEMS: { pane: Pane; label: string; icon: React.ReactNode; key?: string }[] = [
  { pane: 'project', label: 'Explorer', icon: <FilesIcon />, key: 'Ctrl+Shift+E' },
  { pane: 'agent', label: 'Copilot', icon: <SparkleIcon /> },
  { pane: 'todo', label: 'Todo', icon: <TodoIcon /> },
  { pane: 'test', label: 'Test network', icon: <NetworkIcon /> },
  { pane: 'tools', label: 'Tools', icon: <WrenchIcon /> },
  { pane: 'atlas', label: 'Atlas', icon: <BookIcon /> },
]

const AGENT_LIGHT_LABEL: Record<Exclude<AgentLight, 'off'>, string> = {
  working: 'working',
  waiting: 'waiting for your approval',
  done: 'finished',
  error: 'stopped with an error',
}

export function ActivityBar({
  pane,
  sidebarOpen,
  todoCount,
  agentLight,
  onPick,
  onToggleSidebar,
}: {
  pane: Pane
  sidebarOpen: boolean
  todoCount: number
  agentLight: AgentLight
  onPick: (pane: Pane) => void
  onToggleSidebar: () => void
}) {
  const dark = useTheme() === 'dark'
  return (
    <nav className="activity-bar" aria-label="Activity bar">
      <div className="activity-top">
        {ITEMS.map((item) => {
          const on = item.pane === pane && (item.pane !== 'project' || sidebarOpen)
          return (
            <button
              key={item.pane}
              className={on ? 'activity-item on' : 'activity-item'}
              title={item.pane === 'agent' && agentLight !== 'off'
                ? `${item.label} — ${AGENT_LIGHT_LABEL[agentLight]}`
                : item.key ? `${item.label} (${item.key})` : item.label}
              aria-label={item.label}
              aria-pressed={on}
              onClick={() => onPick(item.pane)}
            >
              {item.icon}
              {item.pane === 'todo' && todoCount > 0 && <span className="activity-badge">{todoCount}</span>}
              {item.pane === 'agent' && agentLight !== 'off' && (
                <span className={`agent-light ${agentLight}`} aria-label={AGENT_LIGHT_LABEL[agentLight]} />
              )}
            </button>
          )
        })}
      </div>
      <div className="activity-bottom">
        <button
          className="activity-item"
          title={`${sidebarOpen ? 'Hide' : 'Show'} the explorer (Ctrl+B)`}
          aria-label="Toggle the explorer"
          aria-pressed={sidebarOpen}
          onClick={onToggleSidebar}
        >
          <SidebarIcon />
        </button>
        <button
          className="activity-item"
          title={dark ? 'Switch to the light theme' : 'Switch to the dark theme'}
          aria-label="Toggle theme"
          onClick={toggleTheme}
        >
          {dark ? <SunIcon /> : <MoonIcon />}
        </button>
      </div>
    </nav>
  )
}
