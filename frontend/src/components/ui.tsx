// UI PRIMITIVES — the single seam for adopting an internal design system.
//
// Every generic control and display element the app uses is defined here and
// ONLY here: views (App, ProjectSidebar, FileTree, Preview, DiffPreview,
// CompareView, AggregateView) never render a raw <button>, <select>, <table>,
// <input>, or <textarea> for anything generic — they compose these.
//
// To restyle the app with a component library: reimplement each export below
// on top of the library, keep the props contracts, and delete the matching
// "PRIMITIVES" section of index.css. Nothing outside this file (and that CSS
// section) needs to change.
//
// The two deliberate exceptions — see FRONTEND.md:
//   - tree rows (FileTree) and project rows (ProjectSidebar) are app-specific
//     list rows, styled by the LAYOUT css, though they use Checkbox/Spinner
//     from here for their embedded controls.
//   - pane scaffolding (headers/footers/three-pane flex) is layout, not a
//     control.

import { useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'

import { errorMessage } from '../lib/errors'
import { dragHas, hasExtension, readTreeDrag, TREE_ENTRY_MIME } from '../lib/treeDrag'
import { useDismiss } from '../lib/useDismiss'

// --- buttons -----------------------------------------------------------------

/** Push button. `variant="primary"` is the filled call-to-action. */
export function Button({
  variant = 'default',
  className,
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'default' | 'primary'
}) {
  return (
    <button className={`ui-button ui-button-${variant}${className ? ` ${className}` : ''}`} {...rest}>
      {children}
    </button>
  )
}

/** The round chevron that steps back out of a view (an RTAC's panel, an
 *  email attachment). `small` sits in a row of 26px chips. */
export function BackButton({
  title,
  small = false,
  onClick,
}: {
  title: string
  small?: boolean
  onClick: () => void
}) {
  const size = small ? 14 : 16
  return (
    <button className={small ? 'ui-back small' : 'ui-back'} title={title} aria-label={title} onClick={onClick}>
      <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
        <path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  )
}

/** A navigation link styled as a Button — downloads and external hrefs. */
export function LinkButton({
  children,
  ...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a className="ui-button ui-button-default ui-link-button" {...rest}>
      {children}
    </a>
  )
}

/** Exclusive choice rendered as a joined button strip (Inspect's view
 *  switch, RTAC Exporter's format). `fill` splits the width evenly between segments
 *  instead of sizing each to its label. */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  fill = false,
}: {
  options: { value: T; label: string }[]
  value: T
  onChange: (value: T) => void
  fill?: boolean
}) {
  return (
    <nav className={fill ? 'ui-segmented fill' : 'ui-segmented'}>
      {options.map((option) => (
        <button
          key={option.value}
          className={
            option.value === value ? 'ui-segment active' : 'ui-segment'
          }
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </nav>
  )
}

// --- form controls -----------------------------------------------------------

/** Shared label layout for form controls; a bare control when `label` is unset. */
function withLabel(label: string | undefined, control: ReactElement) {
  if (!label) return control
  return (
    <label className="ui-labeled">
      <span className="ui-label">{label}</span>
      {control}
    </label>
  )
}

/**
 * Labeled dropdown. `onChange` receives the selected value directly. Options
 * are plain strings, or { value, label } pairs when the two differ.
 */
export function Select({
  label,
  value,
  onChange,
  options,
  placeholder,
  variant = 'default',
  disabled = false,
}: {
  label?: string
  value: string
  onChange: (value: string) => void
  options: (string | { value: string; label: string })[]
  placeholder?: string
  /** 'action' sizes the select to its text, for use as a pick-to-act button. */
  variant?: 'default' | 'action'
  disabled?: boolean
}) {
  return withLabel(label, (
    <select
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className={variant === 'action' ? 'ui-select ui-select-action' : 'ui-select'}
    >
      {placeholder !== undefined && <option value="">{placeholder}</option>}
      {options.map((raw) => {
        const { value, label } = typeof raw === 'string' ? { value: raw, label: raw } : raw
        return (
          <option key={value} value={value}>
            {label}
          </option>
        )
      })}
    </select>
  ))
}

/** Single-line text input (settings search); `label` wraps it like Select's.
 *  Accepts `ref` (React 19 ref-as-prop) for callers that manage focus. */
export function TextInput({
  label,
  ...rest
}: React.ComponentProps<'input'> & { label?: string }) {
  return withLabel(label, <input type="text" className="ui-input" {...rest} />)
}

/**
 * Inline name form for list rows (create / rename): autofocused input, Enter
 * commits the trimmed value, Escape cancels. Owns its value and shows the
 * error a rejected onCommit throws — callers keep only an "editing" marker.
 *
 * `suffix` is a tail the typist may not touch (a file's extension): it sits
 * beside the field, greyed and unfocusable, and is appended to what onCommit
 * receives — the field edits the name, never the type.
 */
export function InlineNameForm({
  initial = '',
  placeholder,
  suffix = '',
  onCommit,
  onCancel,
}: {
  initial?: string
  placeholder: string
  /** Immutable tail shown after the field and appended on commit. */
  suffix?: string
  onCommit: (value: string) => Promise<void> | void
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  // Commits mutate identity (renames, creates) — a repeat Enter during the
  // await must not fire a second one.
  const [pending, setPending] = useState(false)
  // Set once the form is finished (Escape, or a successful commit) so the
  // trailing blur cannot fire a second action.
  const done = useRef(false)

  const commit = async () => {
    const trimmed = value.trim()
    if (!trimmed || pending || done.current) return
    setPending(true)
    try {
      await onCommit(trimmed + suffix)
      done.current = true
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setPending(false)
    }
  }

  // Clicking away saves a rename — Enter must not be required. An unchanged
  // or emptied name, or a create form (no initial), just closes: abandoning
  // a create by clicking away must not silently create something.
  const blur = () => {
    if (done.current || pending) return
    const trimmed = value.trim()
    if (initial && trimmed && trimmed !== initial) commit()
    else onCancel()
  }

  return (
    <div className="side-form">
      <div className="side-form-field">
        <TextInput
          autoFocus
          value={value}
          placeholder={placeholder}
          disabled={pending}
          onChange={(e) => setValue(e.target.value)}
          onBlur={blur}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit()
            if (e.key === 'Escape') {
              done.current = true
              onCancel()
            }
          }}
        />
        {suffix && <span className="side-form-suffix">{suffix}</span>}
      </div>
      {error && <div className="side-form-error">{error}</div>}
    </div>
  )
}

/** Multi-line text input (aggregate term list). */
export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea className="ui-textarea" spellCheck={false} {...props} />
}

/** Checkbox supporting the indeterminate (partially-checked) state. */
/** A pill that says whether a view re-reads itself on a timer: a green,
 *  pulsing dot while on, grey while off. */
export function LiveToggle({ live, onChange }: { live: boolean; onChange: (live: boolean) => void }) {
  return (
    <button type="button" className={live ? 'ui-live on' : 'ui-live'} aria-pressed={live}
      title={live ? 'Updating every few seconds' : 'Not updating'} onClick={() => onChange(!live)}>
      <span className="ui-live-dot" />
      Live
    </button>
  )
}

export function Checkbox({
  checked,
  indeterminate = false,
  disabled = false,
  onChange,
  stopClickPropagation = false,
}: {
  checked: boolean
  indeterminate?: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
  /** For checkboxes embedded in clickable rows. */
  stopClickPropagation?: boolean
}) {
  return (
    <input
      type="checkbox"
      className="ui-checkbox"
      checked={checked}
      disabled={disabled}
      ref={(el) => {
        if (el) el.indeterminate = indeterminate
      }}
      onClick={stopClickPropagation ? (e) => e.stopPropagation() : undefined}
      onChange={(e) => onChange(e.target.checked)}
    />
  )
}

/**
 * Where a tool takes its input: drop a file from disk, drag entries from the
 * project tree, or click to browse disk. `extensions` (lowercase, with dots)
 * filters all three. Without `onFile` the zone takes tree entries only.
 * `multiple` passes every matching tree entry; otherwise the first.
 * Children are the zone's copy.
 */
export function DropZone({
  extensions,
  onFile,
  onEntries,
  multiple = false,
  disabled = false,
  children,
}: {
  extensions: string[]
  onFile?: (file: File) => void
  onEntries: (project: string, paths: string[]) => void
  multiple?: boolean
  disabled?: boolean
  children: ReactNode
}) {
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const wanted = extensions.join(' / ')
  const takes = (e: React.DragEvent) => dragHas(e, TREE_ENTRY_MIME) || (Boolean(onFile) && dragHas(e, 'Files'))

  const drop = (e: React.DragEvent) => {
    e.preventDefault()
    setOver(false)
    if (disabled) return
    const tree = readTreeDrag(e)
    if (tree) {
      const matching = tree.paths.filter((p) => hasExtension(p, extensions))
      if (!matching.length) {
        setRefused(`Not a ${wanted}`)
        return
      }
      setRefused(null)
      onEntries(tree.project, multiple ? matching : matching.slice(0, 1))
      return
    }
    const file = e.dataTransfer.files[0]
    if (!file || !onFile) return
    if (!hasExtension(file.name, extensions)) {
      setRefused(`Not a ${wanted}`)
      return
    }
    setRefused(null)
    onFile(file)
  }

  const zone = {
    className: ['drop-zone', onFile ? 'as-button' : '', over ? 'over' : ''].filter(Boolean).join(' '),
    onDragOver: (e: React.DragEvent) => {
      if (disabled || !takes(e)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      setOver(true)
    },
    onDragLeave: () => setOver(false),
    onDrop: drop,
  }
  return (
    <>
      {onFile ? (
        <>
          <input
            ref={input}
            type="file"
            accept={extensions.join(',')}
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) onFile(file)
              e.target.value = ''
            }}
          />
          <button {...zone} disabled={disabled} onClick={() => input.current?.click()}>
            {children}
          </button>
        </>
      ) : (
        <div {...zone}>{children}</div>
      )}
      {refused && <div className="drop-zone-refused">{refused}</div>}
    </>
  )
}

/**
 * Modal scaffold: dimmed click-to-close overlay, the card, a titled head
 * with its ✕. `locked` holds the overlay's close path (mid-commit) — the ✕
 * stays live as the deliberate escape hatch.
 */
export function Modal({
  title,
  onClose,
  locked = false,
  className,
  children,
}: {
  title: string
  onClose: () => void
  locked?: boolean
  /** Extra class on the card, for a modal that needs another width. */
  className?: string
  children: ReactNode
}) {
  return (
    <div className="modal-overlay" onClick={locked ? undefined : onClose}>
      <div className={className ? `modal-card ${className}` : 'modal-card'} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="t">{title}</span>
          <button className="x" onClick={onClose} title="Close">✕</button>
        </div>
        {children}
      </div>
    </div>
  )
}

// --- indicators --------------------------------------------------------------

/** Small inline busy indicator. */
export function Spinner() {
  return <span className="ui-spinner" aria-label="loading" />
}

/**
 * Short status/kind label. Tones: default (purple, item kind), added /
 * removed / edited (diff statuses).
 */
export function Tag({
  tone = 'default',
  children,
}: {
  tone?: 'default' | 'added' | 'removed' | 'edited'
  children: ReactNode
}) {
  return <span className={`ui-tag ui-tag-${tone}`}>{children}</span>
}

// --- structure ---------------------------------------------------------------

/**
 * Uppercase strip heading a block of content. With `onClick` it renders as a
 * button (the collapse toggle); without, a non-interactive label strip.
 */
export function SectionHeader({
  title,
  count,
  caret,
  onClick,
}: {
  title: ReactNode
  count?: ReactNode
  caret?: 'open' | 'closed'
  onClick?: () => void
}) {
  const Element = onClick ? 'button' : 'div'
  return (
    <Element className="ui-section-header" onClick={onClick}>
      {title}
      {count !== undefined && <span className="ui-count">{count}</span>}
      {caret && <span className="ui-section-caret">{caret === 'open' ? '▾' : '▸'}</span>}
    </Element>
  )
}

/** Collapsible titled block (preview sections). Starts open. */
export function CollapsibleSection({
  title,
  count,
  children,
}: {
  title: string
  count?: ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(true)
  return (
    <div className="ui-section">
      <SectionHeader
        title={title}
        count={count}
        caret={open ? 'open' : 'closed'}
        onClick={() => setOpen(!open)}
      />
      {open && children}
    </div>
  )
}

/** Horizontal tab strip with per-tab counts (setting-page sheets). */
export function TabBar({
  tabs,
  activeKey,
  onSelect,
}: {
  tabs: { key: string; label: string; count?: number }[]
  activeKey: string
  onSelect: (key: string) => void
}) {
  return (
    <div className="ui-tabbar">
      {tabs.map((tab) => (
        <button
          key={tab.key}
          className={tab.key === activeKey ? 'ui-tab active' : 'ui-tab'}
          onClick={() => onSelect(tab.key)}
        >
          {tab.label}
          {tab.count !== undefined && <span className="ui-count">{tab.count}</span>}
        </button>
      ))}
    </div>
  )
}

/**
 * A tab strip over ONE pane at a time — the app's single answer to "several
 * tables, one screen": Inspect's setting-page sheets and Compare's changed
 * tables both use it, so a Binary Inputs / Analog Inputs / Binary Outputs
 * split reads the same whether you are browsing a tag list or diffing one.
 * Owns the active key, falling back to the first pane whenever the panes
 * change out from under it. The strip is skipped when a lone pane leaves no
 * choice to make.
 *
 * Panes render as SIBLINGS of the strip (this returns a fragment, not a
 * wrapper) so the surrounding flex column can hand the active table the rest
 * of the pane, with the strip pinned above it.
 */
export function Tabbed<T extends { key: string; label: string; count?: number }>({
  panes,
  children,
}: {
  panes: T[]
  children: (pane: T) => ReactNode
}) {
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const active = panes.find((pane) => pane.key === activeKey) ?? panes[0] ?? null

  if (!active) return null

  return (
    <>
      {panes.length > 1 && (
        <TabBar
          tabs={panes.map(({ key, label, count }) => ({ key, label, count }))}
          activeKey={active.key}
          onSelect={setActiveKey}
        />
      )}
      {children(active)}
    </>
  )
}

// --- data table --------------------------------------------------------------

export interface TableColumn {
  key: string
  label: string
}

export interface TableRow {
  /** Stable identity for React. */
  id: string
  /** Cell content by column key; missing keys render empty. */
  cells: Record<string, ReactNode>
  /** Hover titles by column key (for truncated text). */
  titles?: Record<string, string>
  /** Row tone for diff coloring. */
  tone?: 'added' | 'removed' | 'edited'
}

/**
 * The one table used everywhere: sticky uppercase header, dense mono body,
 * scrolls inside its own viewport. All app tables (setting-page sheets, diff
 * tables, aggregation results, EtherCAT topology) flatten their data into
 * columns + rows before rendering — no rowSpan, no nested tables.
 */
export function DataTable({
  columns,
  rows,
  maxHeight,
}: {
  columns: TableColumn[]
  rows: TableRow[]
  /** CSS length capping the viewport; omit to fill the parent. */
  maxHeight?: string
}) {
  return (
    <div className="ui-table-viewport" style={maxHeight ? { maxHeight } : undefined}>
      <table className="ui-table">
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key}>{column.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className={row.tone ? `tone-${row.tone}` : undefined}>
              {columns.map((column) => (
                <td key={column.key} title={row.titles?.[column.key]}>
                  {row.cells[column.key] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// --- context menu ------------------------------------------------------------

export interface ContextMenuItem {
  /** A separator row when true; every other field is ignored. */
  separator?: boolean
  label?: ReactNode
  /** Destructive action — tinted like the delete row actions. */
  danger?: boolean
  onClick?: () => void
}

/**
 * Right-click menu at a fixed point. The caller owns the open state (render
 * it only while open) and the items; picking an item runs it and closes.
 * Clicks outside and Escape dismiss. Position clamps to the viewport so a
 * right-click near an edge never spills the menu off screen.
 */
export function ContextMenu({
  x,
  y,
  items,
  onClose,
}: {
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
}) {
  const wrap = useDismiss<HTMLDivElement>(true, onClose, { escape: true })

  useLayoutEffect(() => {
    const el = wrap.current
    if (!el) return
    const box = el.getBoundingClientRect()
    el.style.left = `${Math.max(8, Math.min(x, window.innerWidth - box.width - 8))}px`
    el.style.top = `${Math.max(8, Math.min(y, window.innerHeight - box.height - 8))}px`
  }, [x, y, wrap])

  return (
    <div
      ref={wrap}
      className="context-menu"
      style={{ left: x, top: y }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item, index) =>
        item.separator ? (
          <div key={index} className="ctx-sep" />
        ) : (
          <button
            key={index}
            className={item.danger ? 'ctx-item danger' : 'ctx-item'}
            onClick={() => {
              onClose()
              item.onClick?.()
            }}
          >
            {item.label}
          </button>
        ),
      )}
    </div>
  )
}

/**
 * The hover rename/delete icon on list rows (projects, sources, notes,
 * files). A span, not a button - rows are already buttons; the click stops
 * propagating so the row click survives underneath.
 */
const ROW_ACTION_GLYPHS = {
  rename: '\u270E',
  delete: '\u2715',
  archive: '\u21E9',
  unarchive: '\u21E7',
}

export function RowAction({
  kind,
  title,
  onClick,
}: {
  kind: 'rename' | 'delete' | 'archive' | 'unarchive'
  title: string
  onClick: () => void
}) {
  // Every non-delete action shares the rename look (quiet, ink on hover);
  // only ✕ turns red.
  return (
    <span
      className={kind === 'delete' ? 'entry-delete' : 'entry-delete entry-rename'}
      title={title}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
    >
      {ROW_ACTION_GLYPHS[kind]}
    </span>
  )
}
