import { isTextFile } from '../lib/fileNodes'
import type { ArtifactKindName } from '../types'

// Stroke icons for the tree rows (lucide outlines), sized and colored by the
// .tree-icon / .tree-chevron CSS. App-specific row decoration, not a ui.tsx
// primitive — the tree rows are LAYOUT, like FileTree's category glyphs.

function icon(path: React.ReactNode, className = 'tree-icon') {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {path}
    </svg>
  )
}

export const Chevron = ({ open }: { open: boolean }) =>
  icon(<path d="m9 18 6-6-6-6" />, open ? 'tree-chevron open' : 'tree-chevron')

export const FolderIcon = ({ open }: { open: boolean }) =>
  open
    ? icon(
        <path d="m6 14 1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.93a2 2 0 0 1 1.66.9l.82 1.2a2 2 0 0 0 1.66.9H18a2 2 0 0 1 2 2v2" />,
        'tree-icon folder',
      )
    : icon(
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />,
        'tree-icon folder',
      )

export const FileIcon = () =>
  icon(
    <>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
    </>,
  )

export const NoteIcon = () =>
  icon(
    <>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 9H8" />
      <path d="M16 13H8" />
      <path d="M16 17H8" />
    </>,
  )

/** A settings artifact's icon: the page with slider marks, tinted by its
 *  kind (.kind-* colours), so it holds the same 15px slot as every other
 *  row's icon and the names stay in one column. */
export const ArtifactIcon = ({ kind }: { kind: ArtifactKindName }) =>
  icon(
    <>
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M8 12h8" />
      <path d="M10 11v2" />
      <path d="M8 17h8" />
      <path d="M14 16v2" />
    </>,
    `tree-icon kind-${kind}`,
  )

/** The short label each settings kind wears: a tag after the name in the
 *  tree. */
export const KIND_LABEL: Record<ArtifactKindName, string> = {
  rtac: 'RTAC',
  rdb: 'RDB',
  scd: 'SCD',
  sw: 'SW',
}

/** What a file row (or an editor tab, or a palette entry) leads with: the
 *  tinted settings page for an artifact, the note glyph for text, the plain
 *  page otherwise. */
export function LeafGlyph({ name, kind }: { name: string; kind: ArtifactKindName | null }) {
  if (kind) return <ArtifactIcon kind={kind} />
  return isTextFile(name) ? <NoteIcon /> : <FileIcon />
}

/** The kind's label as a tag after a tree row's name. */
export const KindTag = ({ kind }: { kind: ArtifactKindName }) => (
  <span className={`kind-tag kind-${kind}`}>{KIND_LABEL[kind]}</span>
)
