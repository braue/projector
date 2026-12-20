// The editor area's open tabs — what an IDE calls its editor group. A tab is
// a file (a live entry or an archived version, shown by whichever viewer its
// kind calls for) or a comparison of two refs.
//
// Every file opened gets a tab of its own, and it stays until closed (✕,
// middle-click, Ctrl+W). There is no VS Code-style "preview" tab that the
// next click reuses.
//
// Tabs are per project: each project keeps its own set, so switching away
// and back restores it — in the same render as the switch, so no editor ever
// mounts one project's file under another project's name. Only the ACTIVE tab is mounted. Every viewer binds
// Ctrl+F on the window, and a large RTAC inspection holds a lot of DOM, so
// hidden editors are not kept alive; they reload when shown again.

import { useCallback, useState } from 'react'

export type EditorTab =
  | { id: string; type: 'file'; path: string }
  | { id: string; type: 'compare'; original: string; updated: string }

interface TabsState {
  tabs: EditorTab[]
  active: string | null
}

const EMPTY: TabsState = { tabs: [], active: null }

const fileId = (path: string) => `file:${path}`
const compareId = (original: string, updated: string) => `compare:${original}\u0000${updated}`

/** The paths a tab shows (one for a file, two for a comparison). */
export function tabPaths(tab: EditorTab): string[] {
  return tab.type === 'file' ? [tab.path] : [tab.original, tab.updated]
}

/** Where a new tab goes: right after the active one, as in an IDE. */
function insertAfterActive(state: TabsState, tab: EditorTab): EditorTab[] {
  const at = state.tabs.findIndex((t) => t.id === state.active)
  if (at < 0) return [...state.tabs, tab]
  return [...state.tabs.slice(0, at + 1), tab, ...state.tabs.slice(at + 1)]
}

/** Which tab takes over when `id` closes: the one to its right, else left. */
function neighbour(tabs: EditorTab[], id: string): string | null {
  const at = tabs.findIndex((t) => t.id === id)
  if (at < 0) return null
  return tabs[at + 1]?.id ?? tabs[at - 1]?.id ?? null
}

export function useEditorTabs(project: string | null) {
  const [byProject, setByProject] = useState<ReadonlyMap<string, TabsState>>(() => new Map())
  const state = (project !== null && byProject.get(project)) || EMPTY

  /** Update the open project's tabs (no project: nothing to update). */
  const setState = useCallback((update: (current: TabsState) => TabsState) => {
    if (project === null) return
    setByProject((all) => {
      const current = all.get(project) ?? EMPTY
      const next = update(current)
      if (next === current) return all
      return new Map(all).set(project, next)
    })
  }, [project])

  /** Show `path`: its existing tab, else a new one beside the active tab. */
  const openFile = useCallback((path: string) => {
    setState((current) => {
      const id = fileId(path)
      if (current.tabs.some((t) => t.id === id)) return current.active === id ? current : { ...current, active: id }
      return { tabs: insertAfterActive(current, { id, type: 'file', path }), active: id }
    })
  }, [setState])

  const openCompare = useCallback((original: string, updated: string) => {
    setState((current) => {
      const id = compareId(original, updated)
      if (current.tabs.some((t) => t.id === id)) return { ...current, active: id }
      return { tabs: insertAfterActive(current, { id, type: 'compare', original, updated }), active: id }
    })
  }, [setState])

  const activate = useCallback((id: string) => {
    setState((current) => (current.tabs.some((t) => t.id === id) ? { ...current, active: id } : current))
  }, [setState])

  const close = useCallback((id: string) => {
    setState((current) => {
      if (!current.tabs.some((t) => t.id === id)) return current
      const active = current.active === id ? neighbour(current.tabs, id) : current.active
      return { tabs: current.tabs.filter((t) => t.id !== id), active }
    })
  }, [setState])

  const closeOthers = useCallback((id: string) => {
    setState((current) => ({ tabs: current.tabs.filter((t) => t.id === id), active: id }))
  }, [setState])

  const closeAll = useCallback(() => setState(() => EMPTY), [setState])

  /** Ctrl+Tab / Ctrl+Shift+Tab: the next or previous tab, wrapping. */
  const cycle = useCallback((step: 1 | -1) => {
    setState((current) => {
      if (current.tabs.length < 2) return current
      const at = current.tabs.findIndex((t) => t.id === current.active)
      const next = current.tabs[(at + step + current.tabs.length) % current.tabs.length]
      return { ...current, active: next.id }
    })
  }, [setState])

  /** Original ⇄ updated, in place. */
  const swapCompare = useCallback((id: string) => {
    setState((current) => {
      const tab = current.tabs.find((t) => t.id === id)
      if (!tab || tab.type !== 'compare') return current
      const swapped: EditorTab = {
        id: compareId(tab.updated, tab.original), type: 'compare', original: tab.updated, updated: tab.original,
      }
      // The swapped pair may already have a tab of its own: keep just one.
      const tabs = current.tabs
        .filter((t) => t.id !== swapped.id)
        .map((t) => (t.id === id ? swapped : t))
      return { tabs, active: current.active === id ? swapped.id : current.active }
    })
  }, [setState])

  /** Drop tabs whose files are gone (deleted, renamed, moved away). */
  const prune = useCallback((exists: (path: string) => boolean) => {
    setState((current) => {
      const keep = current.tabs.filter((t) => tabPaths(t).every(exists))
      if (keep.length === current.tabs.length) return current
      let active = current.active
      if (active !== null && !keep.some((t) => t.id === active)) {
        // The closest surviving tab to where the active one was.
        const at = current.tabs.findIndex((t) => t.id === active)
        const after = current.tabs.slice(at + 1).find((t) => keep.includes(t))
        const before = current.tabs.slice(0, at).reverse().find((t) => keep.includes(t))
        active = (after ?? before)?.id ?? null
      }
      return { tabs: keep, active }
    })
  }, [setState])

  /** A project renamed keeps its tabs; one deleted drops them. */
  const moveProject = useCallback((from: string, to: string | null) => {
    setByProject((all) => {
      const tabs = all.get(from)
      if (!tabs) return all
      const next = new Map(all)
      next.delete(from)
      if (to !== null) next.set(to, tabs)
      return next
    })
  }, [])

  const activeTab = state.tabs.find((t) => t.id === state.active) ?? null

  return {
    tabs: state.tabs,
    activeTab,
    openFile, openCompare, activate, close, closeOthers, closeAll, cycle, swapCompare, prune, moveProject,
  }
}

export type EditorTabs = ReturnType<typeof useEditorTabs>
