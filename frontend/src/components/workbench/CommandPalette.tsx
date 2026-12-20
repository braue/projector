// The command palette — VS Code's quick open and command list in one box.
//
//   Ctrl+P            go to a file in the project (fuzzy, by name then path)
//   Ctrl+Shift+P, F1  run a command: ">" in front of the text
//
// Deleting the ">" drops back to files and typing one switches to commands,
// as in VS Code. A command that needs a word from the user (a new project's
// name) turns the box into a prompt for it.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { errorMessage } from '../../lib/errors'
import { useDismiss } from '../../lib/useDismiss'

export interface PalettePrompt {
  placeholder: string
  submit: (value: string) => Promise<void> | void
}

export interface PaletteEntry {
  id: string
  label: string
  /** Muted text after the label: a folder, a category. Matched too. */
  detail?: string
  /** The shortcut, shown at the right. */
  keybinding?: string
  icon?: React.ReactNode
  /** Return a prompt to ask for text before acting. */
  run: () => void | PalettePrompt
}

export type PaletteMode = 'files' | 'commands'

/** Case-insensitive subsequence match: the matched indices, or null. Word
 *  starts and runs score higher, so "gpr" finds "GP.rtac" before "group". */
function fuzzy(query: string, text: string): { score: number; hits: number[] } | null {
  if (!query) return { score: 0, hits: [] }
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  const hits: number[] = []
  let score = 0
  let from = 0
  for (const ch of q) {
    if (ch === ' ') continue
    const at = t.indexOf(ch, from)
    if (at < 0) return null
    const prev = text[at - 1]
    if (at === 0) score += 8
    else if (prev === undefined || /[\s/._\-()]/.test(prev)) score += 6
    else if (text[at] !== t[at] && prev === prev.toLowerCase()) score += 4 // camelHump
    if (hits.length && hits[hits.length - 1] === at - 1) score += 5
    score -= Math.min(at - from, 6) * 0.5
    hits.push(at)
    from = at + 1
  }
  return { score, hits }
}

function Highlighted({ text, hits }: { text: string; hits: number[] }) {
  if (!hits.length) return <>{text}</>
  const marks = new Set(hits)
  const out: React.ReactNode[] = []
  let run = ''
  let runMarked = false
  const flush = (key: number) => {
    if (!run) return
    out.push(runMarked ? <b key={key}>{run}</b> : <span key={key}>{run}</span>)
    run = ''
  }
  for (let i = 0; i < text.length; i += 1) {
    const marked = marks.has(i)
    if (marked !== runMarked) {
      flush(i)
      runMarked = marked
    }
    run += text[i]
  }
  flush(text.length)
  return <>{out}</>
}

const LIMIT = 200

export function CommandPalette({
  mode,
  files,
  commands,
  onClose,
}: {
  /** What it opened on; the ">" in the text decides from then on. */
  mode: PaletteMode
  files: PaletteEntry[]
  commands: PaletteEntry[]
  onClose: () => void
}) {
  const [text, setText] = useState(mode === 'commands' ? '>' : '')
  const [index, setIndex] = useState(0)
  const [prompt, setPrompt] = useState<PalettePrompt | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const wrap = useDismiss<HTMLDivElement>(true, onClose)

  useEffect(() => {
    input.current?.focus()
  }, [prompt])

  const commandMode = !prompt && text.startsWith('>')
  const query = commandMode ? text.slice(1).trim() : text.trim()

  const results = useMemo(() => {
    if (prompt) return []
    const source = commandMode ? commands : files
    const scored: { entry: PaletteEntry; score: number; hits: number[] }[] = []
    for (const entry of source) {
      const onLabel = fuzzy(query, entry.label)
      if (onLabel) {
        scored.push({ entry, score: onLabel.score + 10, hits: onLabel.hits })
        continue
      }
      // A file also answers to its folder: "station a points".
      const onDetail = entry.detail ? fuzzy(query, `${entry.detail} ${entry.label}`) : null
      if (onDetail) scored.push({ entry, score: onDetail.score, hits: [] })
    }
    if (query) scored.sort((a, b) => b.score - a.score || a.entry.label.length - b.entry.label.length)
    return scored.slice(0, LIMIT)
  }, [prompt, commandMode, commands, files, query])

  // A new query starts at the top.
  useEffect(() => {
    setIndex(0)
  }, [query, commandMode])

  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>('.palette-row.active')?.scrollIntoView({ block: 'nearest' })
  }, [index])

  const runEntry = (entry: PaletteEntry) => {
    const next = entry.run()
    if (next) {
      setPrompt(next)
      setText('')
      setError(null)
    } else {
      onClose()
    }
  }

  const submitPrompt = async () => {
    if (!prompt || busy) return
    const value = text.trim()
    if (!value) return
    setBusy(true)
    try {
      await prompt.submit(value)
      onClose()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose()
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (prompt) submitPrompt()
      else if (results[index]) runEntry(results[index].entry)
    } else if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) {
      e.preventDefault()
      if (results.length) setIndex((i) => (i + 1) % results.length)
    } else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p' && !e.shiftKey)) {
      e.preventDefault()
      if (results.length) setIndex((i) => (i - 1 + results.length) % results.length)
    } else if (e.key === 'PageDown') {
      e.preventDefault()
      setIndex((i) => Math.min(i + 10, Math.max(results.length - 1, 0)))
    } else if (e.key === 'PageUp') {
      e.preventDefault()
      setIndex((i) => Math.max(i - 10, 0))
    }
  }

  const placeholder = prompt
    ? prompt.placeholder
    : commandMode
      ? 'Type the name of a command to run'
      : 'Search files by name (type > for commands)'

  return (
    <div className="palette" ref={wrap} role="dialog" aria-label="Command palette">
      <div className="palette-input-row">
        <input
          ref={input}
          className="palette-input"
          value={text}
          placeholder={placeholder}
          spellCheck={false}
          aria-label={placeholder}
          onChange={(e) => {
            setText(e.target.value)
            setError(null)
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      {prompt ? (
        <div className="palette-hint">
          {error
            ? <span className="palette-error">{error}</span>
            : busy ? 'Working…' : 'Press Enter to confirm or Escape to cancel'}
        </div>
      ) : (
        <div className="palette-list" ref={list} role="listbox">
          {results.length === 0 && (
            <div className="palette-empty">
              {commandMode ? 'No matching commands' : files.length ? 'No matching files' : 'No project open'}
            </div>
          )}
          {results.map(({ entry, hits }, i) => (
            <div
              key={entry.id}
              role="option"
              aria-selected={i === index}
              className={i === index ? 'palette-row active' : 'palette-row'}
              onMouseMove={() => i !== index && setIndex(i)}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runEntry(entry)}
            >
              {entry.icon && <span className="palette-icon">{entry.icon}</span>}
              <span className="palette-label"><Highlighted text={entry.label} hits={hits} /></span>
              {entry.detail && <span className="palette-detail">{entry.detail}</span>}
              {entry.keybinding && <kbd className="palette-key">{entry.keybinding}</kbd>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
