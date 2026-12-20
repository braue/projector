import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { marked } from 'marked'

import {
  CATEGORIES,
  breadcrumb,
  docById,
  docsInCategory,
  docsInReadingOrder,
  extraCategories,
  groupLabel,
} from '../atlas/content'
import type { Doc } from '../atlas/content'
import { search, highlightParts } from '../atlas/search'
import { folderShort, selOpen, selStatus, selText } from '../atlas/selDocs'
import type { SelStatus, SelTextGroup } from '../atlas/selDocs'
import { saveSettings, setting } from '../lib/settings'
import { useDebounced } from '../lib/useDebounced'
import { useTheme } from '../lib/theme'
import { FindBar, useFindInPage } from './FindBar'
import '../atlas/atlas.css'

// Atlas mode — the field-knowledge library (src/atlas/content/, in this
// repo), embedded whole: category rail with search on the left, the document
// on the right,
// with an "On this page" section rail. HTML field guides render in a
// sandboxed-by-srcDoc iframe and get DOC_SKIN injected at render time
// (screen-only, so the pages' own print styles survive). DOC_SKIN restyles
// them in projector's palette — the iframe is a separate document, so the
// tokens are mirrored into it rather than inherited.
// The skin also carries a click handler that turns `atlas:<doc id>` links
// inside a page into a navigation message for this shell.

/* The iframe is a separate document, so projector's tokens cannot cascade in.
   The VALUES have to be restated inside the frame — but they are read off the
   parent at render time rather than copied here, so the two can never drift.
   Adding a token to the skin means adding its name to this list. */
const SKIN_TOKENS = [
  'card', 'bg', 'ink', 'muted', 'border', 'border-soft', 'fill',
  'accent', 'accent-tint', 'bad', 'bad-tint', 'warn', 'warn-tint', 'warn-line',
  'ink-soft', 'ghost', 'bad-ink', 'warn-ink', 'ok-ink',
  'ok', 'ok-tint', 'ghost-soft', 'on-accent', 'shadow-raised', 'shadow-menu',
  'font-ui', 'font-display', 'font-mono',
]

/* The bundled faces are declared in the parent's stylesheets; the frame
   cannot see them, so their @font-face rules are restated inside it too
   (same origin, so the font files resolve the same way). */
function fontFaces(): string {
  const rules: string[] = []
  for (const sheet of Array.from(document.styleSheets)) {
    let list: CSSRuleList
    try {
      list = sheet.cssRules
    } catch {
      continue
    }
    for (const rule of Array.from(list)) if (rule instanceof CSSFontFaceRule) rules.push(rule.cssText)
  }
  return rules.join('\n')
}

function skinTokens(): string {
  const root = getComputedStyle(document.documentElement)
  const values = SKIN_TOKENS.map((n) => `--${n}: ${root.getPropertyValue(`--${n}`).trim()};`)
  return `${fontFaces()}\n:root { ${values.join(' ')} }`
}

const DOC_SKIN = `<style id="atlas-skin">@media screen {
  html { scroll-behavior: smooth; }
  body {
    font-family: var(--font-ui);
    font-size: 14.5px; line-height: 1.7; color: var(--ink); background: var(--card);
    max-width: 800px; margin: 0 auto; padding: 40px 40px 110px;
    -webkit-font-smoothing: antialiased;
  }
  .masthead { background: transparent; border: 0; border-radius: 0; padding: 0 0 22px; margin-bottom: 26px; border-bottom: 1px solid var(--border); }
  .masthead h1 { font-family: var(--font-display); font-size: 32px; font-weight: 700; letter-spacing: -0.025em; line-height: 1.1; color: var(--ink); margin-bottom: 10px; }
  .masthead p { color: var(--muted); font-size: 14px; line-height: 1.65; margin-bottom: 14px; }
  .chips span {
    border: 1px solid var(--border); background: var(--fill); color: var(--muted);
    border-radius: 999px; padding: 2px 9px; font-size: 11px; font-weight: 600; margin-right: 5px;
  }
  h2 {
    font-family: var(--font-display); font-size: 20px; font-weight: 650; letter-spacing: -0.01em; color: var(--ink);
    margin: 36px 0 12px; padding-top: 22px; border-top: 1px solid var(--border);
  }
  h2 .num {
    background: transparent; color: var(--accent); width: auto; height: auto;
    font-size: 13px; font-weight: 700; border-radius: 0;
  }
  h2 .num::after { content: '.'; }
  h3 { font-size: 15px; font-weight: 650; color: var(--ink); margin: 22px 0 7px; }
  h4 { font-size: 12px; font-weight: 600; letter-spacing: 0; text-transform: none; color: var(--muted); margin: 18px 0 6px; }
  p { margin-bottom: 11px; }
  ul, ol { margin: 0 0 11px 22px; }
  li { margin-bottom: 5px; }
  strong { color: var(--ink); font-weight: 650; }
  code {
    background: var(--fill); border: 1px solid var(--border); border-radius: 5px;
    padding: 1px 5px; font-family: var(--font-mono); font-size: 0.88em;
  }
  pre { background: var(--bg); border: 1px solid var(--border); border-radius: 8px; font-family: var(--font-mono); font-size: 12px; }
  pre code { background: none; border: 0; padding: 0; font-size: inherit; }
  table { font-size: 13px; margin: 12px 0 18px; }
  th {
    font-size: 12px; font-weight: 600; letter-spacing: 0; text-transform: none; color: var(--muted);
    border-bottom: 1px solid var(--border); padding: 7px 12px 7px 0;
  }
  td { border-bottom: 1px solid var(--border-soft); padding: 7px 12px 7px 0; }
  .card {
    border: 0; border-radius: 14px;
    padding: 14px 18px; background: var(--bg); margin-bottom: 12px;
  }
  .card h4 { color: var(--accent); }
  /* A callout is neutral; .warn and .keyfact are the same block carrying the
     amber and red tones. They must keep their own left border and tint — the
     skin used to flatten all three to accent-green on grey, which threw the
     signal away. */
  .callout, .warn, .keyfact {
    background: var(--accent-tint); border: 0;
    border-radius: 14px; padding: 12px 17px; margin: 14px 0;
  }
  .warn { background: var(--warn-tint); }
  .keyfact { background: var(--bad-tint); }
  .grid3 > div { border: 1px solid var(--border); border-radius: 8px; padding: 12px 15px; }
  .fig { border: 1px solid var(--border); border-radius: 10px; padding: 16px; margin: 18px 0; background: var(--card); }
  .figcap { font-size: 12px; color: var(--muted); margin-top: 8px; line-height: 1.55; }
  .footnote {
    font-size: 12.5px; color: var(--muted); border-top: 1px solid var(--border);
    margin-top: 40px; padding-top: 18px; line-height: 1.65;
  }
  .seealso { border-top: 1px solid var(--border); margin-top: 36px; padding-top: 20px; }
  .seealso b { font-size: 12px; font-weight: 600; letter-spacing: 0; text-transform: none; color: var(--muted); margin-bottom: 10px; }
  .seealso a {
    border: 1px solid var(--border); background: var(--card); border-radius: 999px;
    padding: 5px 14px; font-size: 13px; margin: 0 6px 8px 0;
  }
  .seealso a:hover { background: var(--fill); text-decoration: none; }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  /* Find-in-page hits. The shell's bar drives this document through
     lib/findInPage.ts, and a highlight registry is per-document — so the
     names it paints with have to be styled in here as well. */
  ::highlight(pj-find) { background: var(--warn-tint); color: var(--ink); }
  ::highlight(pj-find-on) { background: var(--warn); color: var(--ink); }
}</style>
<script>
document.addEventListener('click', function (e) {
  var el = e.target
  while (el && el.nodeName !== 'A') el = el.parentElement
  if (!el) return
  var href = el.getAttribute('href') || ''
  if (href.charAt(0) === '#') {
    var t = document.getElementById(href.slice(1))
    if (t) { e.preventDefault(); t.scrollIntoView({ behavior: 'smooth', block: 'start' }) }
  } else if (href.slice(0, 6) === 'atlas:') {
    e.preventDefault()
    parent.postMessage({ atlasNavigate: href.slice(6) }, '*')
  }
})
document.addEventListener('keydown', function (e) {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault()
    parent.postMessage({ atlasFind: 'open' }, '*')
  } else if (e.key === 'Escape') {
    parent.postMessage({ atlasFind: 'close' }, '*')
  }
})
</script>`

/* Dark only: the pages hard-code their light palette — inline backgrounds and
   the SVG diagrams' fill/stroke attributes — which the token skin cannot
   reach. CSS beats a presentation attribute, so each literal the pages use is
   remapped onto its token here. */
const SVG_REMAP: [string, string, string[]][] = [
  ['fill', 'var(--card)', ['#fff', '#ffffff']],
  ['fill', 'var(--bg)', ['#fafbfc']],
  ['fill', 'var(--fill)', ['#f2f3f5', '#e6e8ec']],
  ['fill', 'var(--border)', ['#e5e7eb', '#d0d3da', '#c9ccd8']],
  ['fill', 'var(--accent-tint)', ['#e7f6f1']],
  ['fill', 'var(--warn-tint)', ['#fdf3e7']],
  ['fill', 'var(--bad-tint)', ['#fbeeee']],
  ['fill', '#22263a', ['#eef0f9', '#eef0f8']],
  ['fill', 'var(--ink)', ['#1a1a22']],
  ['fill', 'var(--ink-soft)', ['#454956']],
  ['fill', 'var(--muted)', ['#6e7180']],
  ['fill', 'var(--ghost)', ['#8a8e9b', '#a9adb8']],
  ['fill', 'var(--bad-ink)', ['#9c3838', '#a32d2d']],
  ['fill', 'var(--warn-ink)', ['#9c6d06', '#7c4a06']],
  ['fill', 'var(--ok-ink)', ['#0d7f63', '#0d8266', '#0d7a60']],
  ['fill', '#8b9be6', ['#5468c4']],
  ['stroke', 'var(--ink)', ['#1a1a22']],
  ['stroke', 'var(--ink-soft)', ['#454956']],
  ['stroke', 'var(--muted)', ['#6e7180', '#8a8e9b']],
  ['stroke', 'var(--ghost)', ['#a9adb8']],
  ['stroke', 'var(--border)', ['#e5e7eb', '#d0d3da']],
  ['stroke', 'var(--warn-line)', ['#f2e2cc']],
  ['stroke', '#24493f', ['#cfe9e1']],
  ['stroke', '#4d2a2a', ['#f0dcdc']],
  ['stroke', '#353b58', ['#dde1f2']],
  ['stroke', '#8b9be6', ['#5468c4']],
]

const DARK_SKIN = `<style id="atlas-dark">@media screen {
  :root { color-scheme: dark; }
  ${SVG_REMAP.map(([attr, to, from]) => `${from.map((f) => `[${attr}="${f}"]`).join(',')} { ${attr}: ${to}; }`).join('\n  ')}
  [style*="background:#fafbfc"] { background: var(--bg) !important; }
  [style*="background:#f2f3f5"] { background: var(--fill) !important; }
  h2 .num[style] { background: transparent !important; }
  [style*="color:#a9adb8"], [style*="color:#8a8e9b"] { color: var(--ghost) !important; }
  [style*="color:#6e7180"] { color: var(--muted) !important; }
  [style*="color:#9c6d06"] { color: var(--warn-ink) !important; }
  .flow .stage { background: var(--card); border-color: var(--border); }
  .flow .stage b, .grid3 b { color: var(--ink); }
  .card.latch { border-left-color: #8b9be6; } .card.latch h3 { color: #8b9be6; }
  .card.pulse h3 { color: var(--warn-ink); }
}</style>`

/* The app's scrollbars (index.css) restated for the frame, which does not
   inherit the shell's stylesheet: thin ink-grey thumbs, no arrow buttons. */
const SCROLLBAR_SKIN = `
  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background: transparent; }
  ::-webkit-scrollbar-button { display: none; }
  ::-webkit-scrollbar-thumb {
    min-height: 32px; border: 2px solid transparent; border-radius: 999px;
    background: color-mix(in srgb, var(--ink) 18%, transparent) padding-box;
  }
  ::-webkit-scrollbar-thumb:hover { background-color: color-mix(in srgb, var(--ink) 32%, transparent); }`

/** The theme-dependent half of the skin: token values, plus the dark remap. */
function themeStyles(): string {
  const dark = document.documentElement.dataset.theme === 'dark' ? DARK_SKIN : ''
  return `<style id="atlas-tokens">@media screen { ${skinTokens()}${SCROLLBAR_SKIN} }</style>${dark}`
}

/* A page that is an app rather than a document (the DAC simulator) opts out
   of the reading skin with <meta name="atlas-skin" content="app">: it lays
   itself out, and takes only the theme — tokens, fonts, dark mode. */
const APP_PAGE = /<meta[^>]+name=["']atlas-skin["'][^>]+content=["']app["']/i

function injectSkin(raw: string): string {
  const skin = APP_PAGE.test(raw) ? themeStyles() : `${DOC_SKIN}${themeStyles()}`
  const i = raw.search(/<\/head>/i)
  if (i >= 0) return raw.slice(0, i) + skin + raw.slice(i)
  return skin + raw
}

function isEditable(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable
}

/** `active` is false while the atlas is mounted but hidden behind the project:
 *  it keeps the reading position alive without letting the view swallow the
 *  keyboard shortcuts meant for the pane you can actually see. */
/** The atlas pages' scope; the others are the SEL folders in the index. */
const ATLAS = 'atlas'

export function AtlasView({ active = true }: { active?: boolean }) {
  const [query, setQuery] = useState('')
  // The atlas opens ON a document — the first of the reading order — not on
  // a landing page. The rail is the navigation; a pane that waits for a
  // click is a pane wasted.
  const [selectedId, setSelectedId] = useState<string | null>(
    () => docsInReadingOrder()[0]?.id ?? null,
  )
  const [open, setOpen] = useState<Set<string>>(() => {
    const first = docsInReadingOrder()[0]
    return new Set(first ? [first.category] : [])
  })
  // null until the first search asks. Stays null when there is no backend at
  // all (the standalone atlas), which is how the SEL section stays silently
  // absent there rather than erroring.
  const [selLib, setSelLib] = useState<SelStatus | null>(null)
  // Page hits from inside the SEL PDFs, grouped by document type.
  const [textGroups, setTextGroups] = useState<SelTextGroup[]>([])
  // Which query/scope textGroups answers, so "no pages" waits for the reply.
  const [textFor, setTextFor] = useState('')
  const [byName, setByName] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  // Which source the search box covers: the atlas pages, or one SEL
  // document type (a library folder name).
  const [scope, setScopeState] = useState<string>(() => setting('atlas.searchScope', ATLAS))
  const setScope = useCallback((next: string) => {
    setScopeState(next)
    saveSettings({ 'atlas.searchScope': next }).catch(() => {})
    searchRef.current?.focus()
  }, [])
  const folders = selLib?.fullText.folders ?? []
  // A remembered folder the index no longer has (or no index at all) falls
  // back to the atlas pages.
  const effectiveScope = scope === ATLAS || !selLib || folders.some((f) => f.folder === scope) ? scope : ATLAS
  const showAtlas = effectiveScope === ATLAS
  const showSel = !showAtlas
  const selFolder = showSel ? effectiveScope : null
  // Text search skips short queries; a name search wants them ("27", "7").
  const minQuery = folders.find((f) => f.folder === selFolder)?.byName ? 1 : 3

  const selected = useMemo(() => (selectedId ? docById(selectedId) : null), [selectedId])
  // The index ships with the app, so search always works; the PDF library is
  // optional and only gates whether a hit can auto-open the document.
  // Optimistic until status answers, so the affordance does not flicker.
  const canOpenPdfs = selLib?.rootPresent ?? true
  const debounced = useDebounced(query.trim(), 180)
  const hits = useMemo(() => (debounced && showAtlas ? search(debounced) : []), [debounced, showAtlas])
  const allCategories = useMemo(() => [...CATEGORIES, ...extraCategories()], [])
  const reading = useMemo(() => docsInReadingOrder(), [])

  /* Selecting a doc reveals it in the rail. */
  /* `atlas:<doc id>#<anchor>` lands on a section of the target page. The
     counter re-fires the scroll when the same anchor is asked for twice. */
  const [anchor, setAnchor] = useState<{ id: string; n: number } | null>(null)
  const go = useCallback((target: string) => {
    const [id, frag] = target.split('#')
    const doc = docById(id)
    if (!doc) return
    setSelectedId(id)
    setAnchor(frag ? (prev) => ({ id: frag, n: (prev?.n ?? 0) + 1 }) : null)
    setOpen((prev) => (prev.has(doc.category) ? prev : new Set(prev).add(doc.category)))
  }, [])

  /* Full text of the SEL PDFs — the same words you just searched the guides
     for, run against 124,000 pages of manuals. Short queries are skipped: two
     characters match most of the corpus and the round trip is wasted. */
  useEffect(() => {
    selStatus().then(setSelLib, () => {})
  }, [])

  useEffect(() => {
    if (debounced.length < minQuery || !showSel) {
      setTextGroups([])
      return
    }
    let live = true
    const key = `${selFolder ?? ''}\n${debounced}`
    const land = (groups: SelTextGroup[], names = false) => {
      if (!live) return
      setTextGroups(groups)
      setByName(names)
      setTextFor(key)
    }
    selText(debounced, selFolder)
      .then((result) => land(result.groups ?? [], Boolean(result.byName)), () => land([]))
    return () => {
      live = false
    }
  }, [debounced, showSel, selFolder, minQuery])

  /* Cross-doc links from inside the embedded pages. */
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      const id = (e.data as { atlasNavigate?: string } | null)?.atlasNavigate
      if (typeof id === 'string') go(id)
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [go])

  useEffect(() => {
    if (!active) return
    function onKey(e: KeyboardEvent) {
      if (e.key === '/' && !isEditable(e.target)) {
        e.preventDefault()
        searchRef.current?.focus()
      }
      if (e.key === 'Escape' && document.activeElement === searchRef.current) {
        setQuery('')
        searchRef.current?.blur()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])

  function toggleCategory(id: string) {
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const allOpen = open.size >= allCategories.length
  const idx = selected ? reading.findIndex((d) => d.id === selected.id) : -1
  const prev = idx > 0 ? reading[idx - 1] : null
  const next = idx >= 0 && idx < reading.length - 1 ? reading[idx + 1] : null

  return (
    <>
      <aside className="atl-sidebar">
        <div className="atl-sidebar-head">
          <input
            ref={searchRef}
            className="ui-input atl-search"
            placeholder="Search docs…  ( / )"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            spellCheck={false}
          />
          {selLib?.fullText.available && (
            <div className="atl-scope" role="radiogroup">
              {[
                { id: ATLAS, label: 'Atlas' },
                ...folders.map((f) => ({ id: f.folder, label: folderShort(f.folder) })),
              ].map((s) => (
                <button
                  key={s.id}
                  role="radio"
                  aria-checked={effectiveScope === s.id}
                  className={`atl-scope-chip ${effectiveScope === s.id ? 'on' : ''}`}
                  title={s.id === ATLAS ? undefined : s.id}
                  onClick={() => setScope(s.id)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="atl-sidebar-body">
          {query.trim() ? (
            <div>
              {showAtlas && (<>
              <div className="atl-section atl-section-atlas">
                <div className="atl-section-head">
                  <span className="atl-section-title">Atlas guides</span>
                  <span className="ui-count atl-section-count">{hits.length || 'none'}</span>
                </div>
                <div className="atl-section-sub">Written for you, opens here</div>
              </div>
              {hits.map((h) => (
                <button
                  key={h.doc.id}
                  className={`atl-result ${h.doc.id === selectedId ? 'selected' : ''}`}
                  onClick={() => go(h.doc.id)}
                >
                  <div className="atl-result-top">
                    <span className="atl-result-title">{h.doc.title}</span>
                    <span className="atl-result-cat">{breadcrumb(h.doc)}</span>
                  </div>
                  <Snippet text={h.snippet} query={debounced} />
                </button>
              ))}
              </>)}

              {showSel && debounced.length >= minQuery && selLib?.fullText.available && textGroups.length === 0
                && textFor === `${selFolder ?? ''}\n${debounced}` && (
                <div className="atl-sel-note atl-scope-empty">No pages match.</div>
              )}
              {textGroups.length > 0 && (
                <div className="atl-sel-block alone">
                  <div className="atl-section atl-section-sel">
                    <div className="atl-section-head">
                      <span className="atl-section-title">{selFolder ?? 'SEL documents'}</span>
                      <span className="ui-count atl-section-count">
                        {textGroups.reduce((n, g) => n + g.hits.length, 0)} {byName ? 'documents' : 'pages'}
                      </span>
                    </div>
                    <div className="atl-section-sub">
                      {canOpenPdfs
                        ? <>Source PDFs &mdash; opens in your PDF viewer</>
                        : <>Source PDFs &mdash; library not on this machine, hits won&apos;t open</>}
                    </div>
                  </div>
                  {/* One section per document type, best-matching type first,
                      so manuals cannot bury the application guides. */}
                  {textGroups.map((group) => (
                    <div key={group.folder} className="atl-sel-group">
                      {!selFolder && (
                        <div className="atl-sel-group-head">
                          {group.label}
                          <span className="atl-sel-note-inline">{group.hits.length}</span>
                        </div>
                      )}
                      {group.hits.map((hit) => (
                        <button
                          key={`${hit.path}#${hit.page}`}
                          className={`atl-result atl-text-hit ${hit.title ? 'titled' : ''}`}
                          onClick={canOpenPdfs
                            ? () => selOpen(hit.path, hit.page).catch(() => {})
                            : undefined}
                          title={canOpenPdfs
                            ? (hit.page === null ? `Open ${hit.name}` : `Open ${hit.name} at page ${hit.page}`)
                            : `${hit.name} — the PDF is not on this machine`}
                        >
                          <div className="atl-result-top">
                            <span className="atl-result-title">{hit.title ?? hit.name}</span>
                            <span className="atl-result-cat">
                              {hit.page === null ? `${hit.pages} pp` : `p.${hit.page}`}
                              {canOpenPdfs && <> <span className="atl-ext">&#8599;</span></>}
                            </span>
                          </div>
                          {hit.snippet && <Snippet text={hit.snippet} query={debounced} />}
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <>
              <button
                className="atl-expand-all"
                onClick={() =>
                  setOpen(allOpen ? new Set() : new Set(allCategories.map((c) => c.id)))
                }
              >
                {allOpen ? 'Collapse all' : 'Expand all'}
              </button>
              {allCategories.map((cat) => {
                const docs = docsInCategory(cat.id)
                const isOpen = open.has(cat.id)
                return (
                  <div key={cat.id} className="atl-cat">
                    <button className="atl-cat-head" onClick={() => toggleCategory(cat.id)}>
                      <span className={`atl-chev ${isOpen ? 'open' : ''}`}>▸</span>
                      <span className="atl-cat-label">{cat.label}</span>
                      <span className="ui-count">{docs.length || ''}</span>
                    </button>
                    {isOpen && (
                      <div className="atl-cat-docs">
                        {docs
                          .filter((d) => !d.group)
                          .map((d) => (
                            <AtlasDocRow key={d.id} doc={d} selectedId={selectedId} onSelect={go} />
                          ))}
                        {[...new Set(docs.flatMap((d) => (d.group ? [d.group] : [])))].map((g) => (
                          <div key={g}>
                            <div className="atl-subcat-head">{groupLabel(g)}</div>
                            {docs
                              .filter((d) => d.group === g)
                              .map((d) => (
                                <AtlasDocRow
                                  key={d.id}
                                  doc={d}
                                  selectedId={selectedId}
                                  onSelect={go}
                                  indent
                                />
                              ))}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </>
          )}
        </div>
      </aside>

      <main className="atl-content">
        {selected ? (
          <AtlasDocView doc={selected} prev={prev} next={next} onSelect={go} active={active} anchor={anchor} />
        ) : (
          /* Only reachable when the build embeds no documents at all — the
             atlas content repo was not beside the checkout at build time. */
          <div className="pane-message">No atlas documents are in this build.</div>
        )}
      </main>
    </>
  )
}

function Snippet({ text, query }: { text: string; query: string }) {
  return (
    <div className="atl-result-snippet">
      {highlightParts(text, query).map((p, i) =>
        p.hit ? <mark key={i}>{p.text}</mark> : <span key={i}>{p.text}</span>,
      )}
    </div>
  )
}

function AtlasDocRow(props: {
  doc: Doc
  selectedId: string | null
  onSelect: (id: string) => void
  indent?: boolean
}) {
  const { doc, selectedId, onSelect, indent } = props
  return (
    <button
      className={`atl-doc-row ${doc.id === selectedId ? 'selected' : ''} ${indent ? 'indent' : ''}`}
      onClick={() => onSelect(doc.id)}
      title={doc.summary}
    >
      <span className="atl-doc-title">{doc.title}</span>
    </button>
  )
}

interface Heading {
  text: string
  el: Element
}

function headingText(el: Element): string {
  return (el.textContent ?? '').replace(/^\d+\.?\s*/, '').trim()
}

function OnThisPage({ headings }: { headings: Heading[] }) {
  if (headings.length < 2) return null
  return (
    <nav className="atl-toc">
      <div className="atl-toc-label">On this page</div>
      {headings.map((h, i) => (
        <button
          key={i}
          className="atl-toc-item"
          onClick={() => h.el.scrollIntoView({ behavior: 'smooth', block: 'start' })}
        >
          {h.text}
        </button>
      ))}
    </nav>
  )
}

function PrevNext(props: { prev: Doc | null; next: Doc | null; onSelect: (id: string) => void }) {
  const { prev, next, onSelect } = props
  if (!prev && !next) return null
  return (
    <div className="atl-prevnext">
      {prev ? (
        <button className="atl-pn" onClick={() => onSelect(prev.id)}>
          <span className="atl-pn-dir">← Previous</span>
          <span className="atl-pn-title">{prev.title}</span>
        </button>
      ) : (
        <span />
      )}
      {next && (
        <button className="atl-pn right" onClick={() => onSelect(next.id)}>
          <span className="atl-pn-dir">Next →</span>
          <span className="atl-pn-title">{next.title}</span>
        </button>
      )}
    </div>
  )
}

function AtlasDocView(props: {
  doc: Doc
  prev: Doc | null
  next: Doc | null
  onSelect: (id: string) => void
  active: boolean
  anchor: { id: string; n: number } | null
}) {
  const { doc, prev, next, onSelect, active, anchor } = props
  const [headings, setHeadings] = useState<Heading[]>([])
  const frameRef = useRef<HTMLIFrameElement>(null)
  const articleRef = useRef<HTMLElement>(null)
  const html = useMemo(
    () => (doc.kind === 'md' ? (marked.parse(doc.raw) as string) : ''),
    [doc.kind, doc.raw],
  )
  const srcDoc = useMemo(() => (doc.kind === 'html' ? injectSkin(doc.raw) : ''), [doc.kind, doc.raw])

  // A theme flip re-skins the open page in place — reloading the frame
  // would lose the reading position.
  const theme = useTheme()
  useEffect(() => {
    const d = frameRef.current?.contentDocument
    if (!d?.head || !d.getElementById('atlas-tokens')) return
    d.getElementById('atlas-tokens')?.remove()
    d.getElementById('atlas-dark')?.remove()
    d.head.insertAdjacentHTML('beforeend', themeStyles())
  }, [theme])

  // --- find in page (Ctrl+F) --------------------------------------------------
  // The sidebar search finds DOCUMENTS; this finds words inside the one you
  // are reading. HTML guides live in an iframe, so the bar drives the frame's
  // document — the shared engine takes the root it is given, wherever it
  // lives. `painted` tells it the document underneath was replaced.
  const [painted, setPainted] = useState(0)

  /* Whichever element holds this doc's text — frame body or rendered prose. */
  const findRoot = useCallback(
    (): HTMLElement | null => (doc.kind === 'html'
      ? frameRef.current?.contentDocument?.body ?? null
      : articleRef.current),
    [doc.kind],
  )

  const find = useFindInPage({ getRoot: findRoot, active, epoch: painted })
  const { openFind, closeFind } = find

  /* Ctrl+F landing INSIDE the iframe arrives as a message instead — the
     shell's own keydown listener never sees it (DOC_SKIN forwards it). */
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      const which = (e.data as { atlasFind?: string } | null)?.atlasFind
      if (which === 'open') openFind()
      else if (which === 'close') closeFind()
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [openFind, closeFind])

  /* Markdown is written into the article by hand instead of through
     dangerouslySetInnerHTML: React rewrites that subtree on EVERY render of
     this component, and re-rendered prose is prose whose nodes find-in-page's
     ranges no longer point at. Owning the innerHTML ourselves keeps the
     rendered document stable between doc changes. */
  useEffect(() => {
    setHeadings([])
    if (doc.kind !== 'md') return
    const a = articleRef.current
    if (!a) return
    a.innerHTML = html
    setHeadings([...a.querySelectorAll('h2')].map((el) => ({ text: headingText(el), el })))
    setPainted((n) => n + 1)
  }, [doc.id, doc.kind, html])

  const scrollToAnchor = useCallback(() => {
    if (!anchor) return
    const root = doc.kind === 'html' ? frameRef.current?.contentDocument : articleRef.current
    root?.querySelector(`[id="${CSS.escape(anchor.id)}"]`)?.scrollIntoView({ block: 'start' })
  }, [anchor, doc.kind])

  /* Same page, new anchor: the frame does not reload, so scroll now. */
  useEffect(() => {
    scrollToAnchor()
  }, [scrollToAnchor])

  function collectFrameHeadings() {
    const d = frameRef.current?.contentDocument
    if (!d) return
    scrollToAnchor()
    setHeadings([...d.querySelectorAll('h2')].map((el) => ({ text: headingText(el), el })))
    // A new page is a new document: whatever find had matched is gone with
    // the old one, so the search has to run again against this one.
    setPainted((n) => n + 1)
  }

  /* atlas: links inside rendered markdown */
  function onArticleClick(e: React.MouseEvent) {
    let el = e.target as HTMLElement | null
    while (el && el.nodeName !== 'A') el = el.parentElement
    const href = el?.getAttribute('href') ?? ''
    if (href.startsWith('atlas:')) {
      e.preventDefault()
      onSelect(href.slice(6))
    }
  }

  return (
    <div className="atl-docview">
      <div className="atl-docbar">
        <span className="atl-docbar-cat">{breadcrumb(doc)}</span>
        <span className="atl-docbar-title">{doc.title}</span>
      </div>
      {find.open && (
        <FindBar
          inputRef={find.inputRef}
          term={find.term}
          onTerm={find.setTerm}
          count={find.count}
          onStep={find.step}
          onClose={find.closeFind}
        />
      )}
      <div className="atl-doc-body">
        <div className="atl-doc-scroll">
          {doc.kind === 'html' ? (
            <iframe
              ref={frameRef}
              className="atl-doc-frame"
              title={doc.title}
              srcDoc={srcDoc}
              onLoad={collectFrameHeadings}
            />
          ) : (
            /* Content comes from the effect above, not from React. */
            <article className="atl-prose" ref={articleRef} onClick={onArticleClick} />
          )}
          <PrevNext prev={prev} next={next} onSelect={onSelect} />
        </div>
        <OnThisPage headings={headings} />
      </div>
    </div>
  )
}

