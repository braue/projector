import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'

import { fileRawUrl, searchPdfFile } from '../api'
import { errorMessage } from '../lib/errors'
import { useDebounced } from '../lib/useDebounced'
import type { PdfMatch } from '../types'
import { FindBar, findCount, useFindBox } from './FindBar'
import type { PdfTarget } from './PdfPages'

/** The viewer and pdf.js load the first time a PDF is opened, not with the
 *  app. */
const LazyPdfPages = lazy(() => import('./PdfPages').then((m) => ({ default: m.PdfPages })))

export function PdfPages(props: { url: string; target?: PdfTarget | null; highlight?: string }) {
  return (
    <Suspense fallback={<div className="pane-message">Loading…</div>}>
      <LazyPdfPages {...props} />
    </Suspense>
  )
}

// PDFs render with the app's own viewer (PdfPages: pdf.js pages, our
// toolbar), at the raw-bytes endpoint. Archived versions address by their
// real `.versions/…` path, which the endpoint serves like any other file.
//
// FIND (Ctrl+F): the backend reads the document's text and answers with
// PAGES — each hit listed with the line it sits in — and picking one scrolls
// the viewer there, where the term is highlighted on the page. A page number
// is the actionable answer in a drawing set anyway; the snippet is what
// tells you which hit is the one you want.

export function PdfView({ project, path }: { project: string; path: string }) {
  const { open, term, setTerm, inputRef, closeFind } = useFindBox(true)
  const [matches, setMatches] = useState<PdfMatch[]>([])
  const [total, setTotal] = useState(0)
  const [at, setAt] = useState(0)
  const [target, setTarget] = useState<PdfTarget | null>(null)
  const [reading, setReading] = useState(false)
  // A scanned drawing set is images of paper: there is nothing to search,
  // which is worth saying rather than answering every term with "none".
  const [textless, setTextless] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const needle = useDebounced(term.trim(), 220)

  /* Opening warms the document: reading a 600-page drawing set takes a
     moment, and it should happen while the term is still being typed rather
     than after it. The empty query is the warm — the backend caches the text
     either way, so the first real search lands on a hot document. */
  useEffect(() => {
    if (!open) return
    let live = true
    setError(null)
    searchPdfFile(project, path, '')
      .then((result) => live && setTextless(result.hasText === false))
      .catch((err) => live && setError(errorMessage(err)))
    return () => {
      live = false
    }
  }, [open, project, path])

  useEffect(() => {
    if (!open || !needle) {
      setMatches([])
      setTotal(0)
      setAt(0)
      return
    }
    let live = true
    setReading(true)
    searchPdfFile(project, path, needle)
      .then((result) => {
        if (!live) return
        setError(null)
        setTextless(result.hasText === false)
        setMatches(result.matches)
        setTotal(result.total)
        setAt(0)
        // A search lands you on its first hit, the way every find does.
        if (result.matches.length) setTarget((t) => ({ page: result.matches[0].page, seq: (t?.seq ?? 0) + 1 }))
      })
      .catch((err) => live && setError(errorMessage(err)))
      .finally(() => live && setReading(false))
    return () => {
      live = false
    }
  }, [open, needle, project, path])

  const goTo = useCallback(
    (index: number) => {
      if (!matches.length) return
      const next = (index + matches.length) % matches.length
      setAt(next)
      setTarget((t) => ({ page: matches[next].page, seq: (t?.seq ?? 0) + 1 }))
    },
    [matches],
  )

  // Same wording as every other find bar, plus the one state only this one
  // has: a document still being read.
  const count = useMemo(
    () => (needle && reading ? '…' : findCount(needle, matches.length, at)),
    [needle, reading, matches.length, at],
  )

  const src = fileRawUrl(project, path)

  return (
    <main className="preview pdf-view">
      {open && (
        <FindBar
          inputRef={inputRef}
          term={term}
          onTerm={setTerm}
          count={count}
          onStep={(delta) => goTo(at + delta)}
          onClose={closeFind}
          placeholder="Find in this PDF…"
        >
          {error ? (
            <div className="find-note">{error}</div>
          ) : textless && !matches.length ? (
            <div className="find-note">
              No text in this PDF.
            </div>
          ) : needle && !reading ? (
            <>
              {total > matches.length && (
                <div className="find-note">
                  {total} matches — listing the first {matches.length}.
                </div>
              )}
              {matches.length > 0 && (
                <div className="find-hits">
                  {matches.map((hit, index) => (
                    <button
                      key={`${hit.page}:${index}`}
                      className={index === at ? 'find-hit-row on' : 'find-hit-row'}
                      onClick={() => goTo(index)}
                      title={`Go to page ${hit.page}`}
                    >
                      <span className="find-hit-page">p. {hit.page}</span>
                      <span className="find-hit-text">
                        {hit.before}
                        <mark>{hit.match}</mark>
                        {hit.after}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : null}
        </FindBar>
      )}
      <PdfPages key={src} url={src} target={target} highlight={open ? needle : ''} />
    </main>
  )
}
