// The Tools pane — a takeover beside the project, like the atlas: a rail of
// global utilities on the left, the selected tool's interface on the right.
// Opened tools latch-mount and stay mounted while hidden, so a terminal
// session or a half-filled form survives switching between tools. With no
// tool picked (first visit, or "Tools" in the rail) the right side is the
// landing: one card per tool, its icon, name and what it does.

import { useCallback, useEffect, useState } from 'react'

import { useSidebarWidth } from '../lib/usePaneWidth'
import { TOOLS } from './registry'

export function ToolsView({ project, request }: {
  project: string
  /** A tool asked for from elsewhere (the command palette); the nonce makes
   *  asking for the same tool twice count twice. */
  request?: { id: string; nonce: number } | null
}) {
  const [selected, setSelected] = useState<string | null>(null)
  const [everOpened, setEverOpened] = useState<Set<string>>(new Set())
  const { width, startResize } = useSidebarWidth()

  const open = useCallback((id: string) => {
    setSelected(id)
    setEverOpened((current) => (current.has(id) ? current : new Set(current).add(id)))
  }, [])

  useEffect(() => {
    if (request) open(request.id)
  }, [request, open])

  return (
    <>
      <aside className="sources" style={{ width }}>
        <button
          className={selected === null ? 'tools-rail-head selected' : 'tools-rail-head'}
          title="All tools"
          onClick={() => setSelected(null)}
        >
          Tools
        </button>
        <ul className="tool-list">
          {TOOLS.map((tool) => (
            <li key={tool.id}>
              <button
                className={tool.id === selected ? 'tool-entry selected' : 'tool-entry'}
                onClick={() => open(tool.id)}
              >
                <span className="tool-entry-icon"><tool.icon size={16} /></span>
                <span className="tool-entry-name">{tool.label}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="sidebar-resize" onMouseDown={startResize} />
      </aside>
      <main className="preview">
        {selected === null && (
          <div className="tools-landing">
            <h2 className="tools-landing-title">Tools</h2>
            <p className="tools-landing-lead">
              Utilities that work beside any project. Drag inputs in from the explorer, and drag outputs onto a folder to keep them.
            </p>
            <div className="tools-grid">
              {TOOLS.map((tool) => (
                <button key={tool.id} className="tool-card" onClick={() => open(tool.id)}>
                  <span className="tool-card-icon"><tool.icon size={20} /></span>
                  <span className="tool-card-name">{tool.label}</span>
                  <span className="tool-card-desc">{tool.description}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {TOOLS.filter((tool) => everOpened.has(tool.id)).map((tool) => (
          <div key={tool.id} className="tool-host" hidden={tool.id !== selected}>
            <tool.component project={project} active={tool.id === selected} />
          </div>
        ))}
      </main>
    </>
  )
}
