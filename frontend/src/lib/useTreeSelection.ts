// What the tree has picked: the SELECTED path (the highlighted row — a live
// entry, an archived version, or a folder) and rows HELD alongside it with
// ctrl/shift+click (bulk actions act on all of them; two of one kind offer
// Compare). A plain click is a fresh single selection: anything held follows
// the click away.
//
// What the editor area SHOWS is not this: that is the open tabs
// (lib/useEditorTabs.ts). Opening a file from the tree opens a tab for it,
// and switching tabs moves the tree's selection to the tab's file, the way an
// IDE's explorer follows the active editor.

import { useCallback, useState } from 'react'

export function useTreeSelection() {
  const [selected, setSelected] = useState<string | null>(null)
  const [held, setHeld] = useState<string[]>([])

  const select = useCallback((path: string | null) => {
    setSelected(path)
    setHeld([])
  }, [])

  // Ctrl/cmd-click: hold (or let go of) one more row. Letting go of the
  // selected row itself hands the selection to the next held one.
  const toggleHeld = useCallback((path: string) => {
    if (path === selected) {
      setSelected(held[0] ?? null)
      setHeld(held.slice(1))
      return
    }
    if (selected === null) {
      setSelected(path)
      return
    }
    setHeld(held.includes(path) ? held.filter((p) => p !== path) : [...held, path])
  }, [selected, held])

  // Shift-click: hold exactly this range alongside the selection.
  const holdRange = useCallback((paths: string[]) => {
    setHeld(paths.filter((p) => p !== selected))
  }, [selected])

  return { selected, held, select, toggleHeld, holdRange }
}
