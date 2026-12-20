import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { TextLayer, type PDFDocumentProxy } from 'pdfjs-dist'

import { errorMessage } from '../lib/errors'
import { CSS_UNITS, loadPdf } from '../lib/pdfjs'

// The app's PDF viewer: pdf.js draws the pages, the toolbar is ours (page,
// zoom; it opens fitted to the pane's width), so it wears the app's theme instead of Chromium's grey
// viewer. Pages scroll continuously; only those near the view are drawn,
// and pages scrolled far away give their canvases back, so a 600-page
// drawing set opens as fast as a one-pager. Each drawn page has pdf.js's
// text layer over it: text can be selected and copied, and a find term is
// highlighted where it sits (the CSS Custom Highlight API — no DOM changes).
//
// Mount it with key={url}: a new document is a new viewer.

/** Where to go: a page; `seq` makes a repeat jump to the same page scroll. */
export interface PdfTarget {
  page: number
  seq: number
}

/** A page's size in CSS pixels at zoom 1. */
interface Size {
  w: number
  h: number
}

const PAD = 24
const GAP = 16
const ZOOMS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]
/** Canvas pixels one page may use (pdf.js's own viewer limit): large sheets
 *  at high zoom draw at a lower density rather than failing. */
const MAX_CANVAS_PIXELS = 2 ** 25
/** Pages this far outside the view (in view heights) are drawn ahead. */
const AHEAD = '150% 0px'

export function PdfPages({ url, target, highlight }: { url: string; target?: PdfTarget | null; highlight?: string }) {
  const scroller = useRef<HTMLDivElement>(null)
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sizes, setSizes] = useState<Size[]>([])
  const [zoom, setZoom] = useState<number | 'fit'>('fit')
  const [width, setWidth] = useState(0)
  const [current, setCurrent] = useState(1)
  const [pageText, setPageText] = useState<string | null>(null)
  // The page and how far into it the view's top sits: zooming keeps it.
  // Negative: above the first page (the top of the document) — stays put.
  const anchor = useRef({ page: 0, frac: -1 })

  useEffect(() => {
    let live = true
    const task = loadPdf(url)
    task.promise
      .then(async (d) => {
        // Every page is sized like the first until it is drawn (drawing sets
        // are uniform; an odd page corrects itself when it comes into view).
        const first = (await d.getPage(1)).getViewport({ scale: CSS_UNITS })
        if (!live) return
        setSizes(Array.from({ length: d.numPages }, () => ({ w: first.width, h: first.height })))
        setDoc(d)
      })
      .catch((err) => live && setError(errorMessage(err)))
    return () => {
      live = false
      void task.destroy()
    }
  }, [url])

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const observer = new ResizeObserver(() => setWidth(el.clientWidth))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const widest = useMemo(() => Math.max(1, ...sizes.map((s) => s.w)), [sizes])
  const fit = Math.max(0.1, (width - 2 * PAD) / widest)
  const scale = zoom === 'fit' ? fit : zoom

  /** Each page's top, in the scroller. */
  const tops = useMemo(() => {
    const out: number[] = []
    let y = PAD
    for (const s of sizes) {
      out.push(y)
      y += s.h * scale + GAP
    }
    return out
  }, [sizes, scale])

  const pageAt = useCallback(
    (y: number) => {
      let lo = 0
      let hi = tops.length - 1
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        if (tops[mid] <= y) lo = mid
        else hi = mid - 1
      }
      return lo
    },
    [tops],
  )

  const onScroll = () => {
    const el = scroller.current
    if (!el || !tops.length) return
    const top = pageAt(el.scrollTop)
    const h = sizes[top].h * scale + GAP
    anchor.current = { page: top, frac: (el.scrollTop - tops[top]) / h }
    setCurrent(pageAt(el.scrollTop + el.clientHeight / 3) + 1)
  }

  // A new zoom (or a resized pane, in fit mode) keeps the same place in view.
  useLayoutEffect(() => {
    const el = scroller.current
    const { page, frac } = anchor.current
    if (!el || !sizes[page] || frac < 0) return
    el.scrollTop = tops[page] + frac * (sizes[page].h * scale + GAP)
    // Only the scale moves things; tops follows it.
  }, [scale]) // eslint-disable-line react-hooks/exhaustive-deps

  const goTo = useCallback(
    (page: number) => {
      const el = scroller.current
      if (!el || !tops.length) return
      const index = Math.min(tops.length - 1, Math.max(0, page - 1))
      el.scrollTop = tops[index] - GAP / 2
    },
    [tops],
  )

  // Jump when asked (a find hit), once the document is there to jump in.
  useEffect(() => {
    if (target && doc) goTo(target.page)
  }, [target, doc]) // eslint-disable-line react-hooks/exhaustive-deps

  const onSize = useCallback((index: number, size: Size) => {
    setSizes((prev) => {
      const old = prev[index]
      if (!old || (Math.abs(old.w - size.w) < 0.5 && Math.abs(old.h - size.h) < 0.5)) return prev
      const next = prev.slice()
      next[index] = size
      return next
    })
  }, [])

  // The find term, highlighted in every drawn page's text; redrawn as
  // pages draw their text.
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    const paint = () => paintHighlights(el, highlight ?? '')
    paint()
    el.addEventListener('pdf-text', paint)
    return () => {
      el.removeEventListener('pdf-text', paint)
      CSS.highlights?.delete(HIGHLIGHT)
    }
  }, [highlight])

  const step = (dir: 1 | -1) => {
    const next = dir > 0 ? ZOOMS.find((z) => z > scale + 0.001) : [...ZOOMS].reverse().find((z) => z < scale - 0.001)
    setZoom(next ?? (dir > 0 ? ZOOMS[ZOOMS.length - 1] : ZOOMS[0]))
  }

  const commitPage = () => {
    const n = Number(pageText)
    if (Number.isFinite(n) && n >= 1) goTo(Math.round(n))
    setPageText(null)
  }

  const count = sizes.length
  return (
    <div className="pdfv">
      <div className="pdfv-bar">
        <button className="pdfv-button" aria-label="Previous page" disabled={current <= 1} onClick={() => goTo(current - 1)}>
          ‹
        </button>
        <input
          className="pdfv-page"
          aria-label="Page"
          value={pageText ?? String(current)}
          onChange={(e) => setPageText(e.target.value.replace(/\D/g, ''))}
          onFocus={(e) => e.target.select()}
          onBlur={commitPage}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
            if (e.key === 'Escape') {
              setPageText(null)
              e.currentTarget.blur()
            }
          }}
        />
        <span className="pdfv-of">of {count || '…'}</span>
        <button className="pdfv-button" aria-label="Next page" disabled={current >= count} onClick={() => goTo(current + 1)}>
          ›
        </button>
        <span className="pdfv-sep" />
        <button className="pdfv-button" aria-label="Zoom out" onClick={() => step(-1)}>−</button>
        <span className="pdfv-zoom">{Math.round(scale * 100)}%</span>
        <button className="pdfv-button" aria-label="Zoom in" onClick={() => step(1)}>+</button>
      </div>
      <div className="pdfv-scroll" ref={scroller} onScroll={onScroll}>
        {error ? (
          <div className="pane-message">
            This PDF can't be shown here ({error}). Double-click it in the explorer to open it in your PDF program.
          </div>
        ) : !doc ? (
          <div className="pane-message">Loading…</div>
        ) : (
          <div className="pdfv-pages" style={{ paddingTop: PAD, paddingBottom: PAD }}>
            {sizes.map((size, index) => (
              <PageSlot
                key={index}
                doc={doc}
                index={index}
                size={size}
                scale={scale}
                root={scroller}
                onSize={onSize}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** One page: a box of the right size, drawn while it is near the view. */
function PageSlot({ doc, index, size, scale, root, onSize }: {
  doc: PDFDocumentProxy
  index: number
  size: Size
  scale: number
  root: RefObject<HTMLDivElement | null>
  onSize: (index: number, size: Size) => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)

  useEffect(() => {
    const el = host.current
    if (!el) return
    const observer = new IntersectionObserver(([entry]) => setNear(entry.isIntersecting), {
      root: root.current,
      rootMargin: AHEAD,
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [root])

  useEffect(() => {
    const el = host.current
    if (!el) return
    // Far away: give the canvas and text back.
    if (!near) {
      el.replaceChildren()
      return
    }
    let cancelled = false
    let render: { cancel: () => void } | null = null
    let text: TextLayer | null = null
    doc.getPage(index + 1).then((page) => {
      if (cancelled) return
      const natural = page.getViewport({ scale: CSS_UNITS })
      onSize(index, { w: natural.width, h: natural.height })
      const viewport = page.getViewport({ scale: scale * CSS_UNITS })

      const canvas = document.createElement('canvas')
      const area = viewport.width * viewport.height
      const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / area))
      canvas.width = Math.floor(viewport.width * ratio)
      canvas.height = Math.floor(viewport.height * ratio)
      const task = page.render({
        canvas,
        viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      })
      render = task
      // The old drawing stays (stretched) until the new one is ready: a zoom
      // never flashes white.
      task.promise
        .then(() => {
          if (cancelled) return
          const old = el.querySelector('canvas')
          if (old) old.replaceWith(canvas)
          else el.prepend(canvas)
        })
        .catch(() => {})

      const layer = document.createElement('div')
      layer.className = 'textLayer'
      text = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport })
      text
        .render()
        .then(() => {
          if (cancelled) return
          el.querySelector('.textLayer')?.remove()
          el.append(layer)
          el.dispatchEvent(new Event('pdf-text', { bubbles: true }))
        })
        .catch(() => {})
    })
    return () => {
      cancelled = true
      render?.cancel()
      text?.cancel()
    }
  }, [near, doc, index, scale, onSize])

  const factor = scale * CSS_UNITS
  return (
    <div
      ref={host}
      className="pdfv-sheet"
      data-page={index + 1}
      style={{
        width: size.w * scale,
        height: size.h * scale,
        marginBottom: GAP,
        // What pdf.js's text layer sizes itself by.
        ['--scale-factor' as string]: factor,
        ['--total-scale-factor' as string]: factor,
      }}
    />
  )
}

const HIGHLIGHT = 'pdf-find'

/** Mark every occurrence of `term` in the drawn pages' text. A match split
 *  across two text runs is not marked; the page jump still finds it. */
function paintHighlights(root: HTMLElement, term: string) {
  const registry = CSS.highlights
  if (!registry) return
  const needle = term.trim().toLowerCase()
  if (!needle) {
    registry.delete(HIGHLIGHT)
    return
  }
  const ranges: Range[] = []
  for (const span of root.querySelectorAll('.textLayer span')) {
    const node = span.firstChild
    if (!(node instanceof Text)) continue
    const hay = node.data.toLowerCase()
    for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length)) {
      const range = new Range()
      range.setStart(node, at)
      range.setEnd(node, at + needle.length)
      ranges.push(range)
    }
  }
  registry.set(HIGHLIGHT, new Highlight(...ranges))
}
