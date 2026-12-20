// The tab strip over the editor area: one tab per open file or comparison,
// kept until closed. Middle-click or ✕ closes; the right-click menu closes
// others or all.

import { useEffect, useRef, useState } from 'react'

import { findLeafFor, refLabel } from '../../lib/fileNodes'
import type { EditorTab, EditorTabs as Tabs } from '../../lib/useEditorTabs'
import type { FileNode } from '../../types'
import { LeafGlyph } from '../treeIcons'
import { ContextMenu, type ContextMenuItem } from '../ui'
import { CloseIcon, CompareIcon } from './icons'

function tabTitle(tree: FileNode[] | null, tab: EditorTab): { label: string; tooltip: string } {
  if (tab.type === 'file') return { label: refLabel(tree, tab.path), tooltip: tab.path }
  const original = refLabel(tree, tab.original)
  const updated = refLabel(tree, tab.updated)
  return {
    label: `${original} ↔ ${updated}`,
    tooltip: `Compare\n${tab.original}\n↔ ${tab.updated}`,
  }
}

export function EditorTabs({ tree, tabs }: { tree: FileNode[] | null; tabs: Tabs }) {
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  const strip = useRef<HTMLDivElement>(null)

  // Keep the active tab in view when it changes (opened from the tree or
  // reached with Ctrl+Tab).
  const activeId = tabs.activeTab?.id
  useEffect(() => {
    if (!activeId) return
    const el = strip.current?.querySelector<HTMLElement>('.editor-tab.active')
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId])

  if (!tabs.tabs.length) return null

  const menuItems = (id: string): ContextMenuItem[] => [
    { label: 'Close', onClick: () => tabs.close(id) },
    ...(tabs.tabs.length > 1 ? [{ label: 'Close others', onClick: () => tabs.closeOthers(id) }] : []),
    { label: 'Close all', onClick: tabs.closeAll },
  ]

  return (
    <div className="editor-tabs" role="tablist" ref={strip} onWheel={(e) => {
      // A vertical wheel scrolls the strip sideways, as in an IDE.
      if (e.deltaY && strip.current) strip.current.scrollLeft += e.deltaY
    }}>
      {tabs.tabs.map((tab) => {
        const active = tab.id === activeId
        const { label, tooltip } = tabTitle(tree, tab)
        const leaf = tab.type === 'file' && tree ? findLeafFor(tree, tab.path) : null
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={active}
            className={active ? 'editor-tab active' : 'editor-tab'}
            title={tooltip}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault()
                tabs.close(tab.id)
              }
            }}
            onClick={() => tabs.activate(tab.id)}
            onContextMenu={(e) => {
              e.preventDefault()
              setMenu({ x: e.clientX, y: e.clientY, id: tab.id })
            }}
          >
            <span className="editor-tab-icon">
              {tab.type === 'compare'
                ? <CompareIcon size={14} />
                : <LeafGlyph name={leaf?.name ?? tab.path} kind={leaf?.kind ?? null} />}
            </span>
            <span className="editor-tab-label">{label}</span>
            <button
              className="editor-tab-close"
              title="Close (Ctrl+W)"
              aria-label={`Close ${label}`}
              onClick={(e) => {
                e.stopPropagation()
                tabs.close(tab.id)
              }}
            >
              <CloseIcon />
            </button>
          </div>
        )
      })}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.id)} onClose={() => setMenu(null)} />
      )}
    </div>
  )
}
