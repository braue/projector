// The workbench's stroke icons (lucide outlines, ISC — the same family as
// treeIcons.tsx). Sized by the `size` prop, coloured by currentColor.

function svg(size: number, body: React.ReactNode, strokeWidth = 1.6) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {body}
    </svg>
  )
}

type IconProps = { size?: number }

export const FilesIcon = ({ size = 24 }: IconProps) => svg(size, <>
  <path d="M20 7h-3a2 2 0 0 1-2-2V2" />
  <path d="M9 18a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h7l4 4v10a2 2 0 0 1-2 2Z" />
  <path d="M3 7.6v12.8A1.6 1.6 0 0 0 4.6 22h9.8" />
</>)

export const TodoIcon = ({ size = 24 }: IconProps) => svg(size, <>
  <rect x="3" y="5" width="6" height="6" rx="1" />
  <path d="m3 17 2 2 4-4" />
  <path d="M13 6h8" />
  <path d="M13 12h8" />
  <path d="M13 18h8" />
</>)

export const NetworkIcon = ({ size = 24 }: IconProps) => svg(size, <>
  <rect x="16" y="16" width="6" height="6" rx="1" />
  <rect x="2" y="16" width="6" height="6" rx="1" />
  <rect x="9" y="2" width="6" height="6" rx="1" />
  <path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3" />
  <path d="M12 12V8" />
</>)

export const WrenchIcon = ({ size = 24 }: IconProps) => svg(size,
  <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />)

export const BookIcon = ({ size = 24 }: IconProps) => svg(size, <>
  <path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
  <path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
</>)

export const SearchIcon = ({ size = 16 }: IconProps) => svg(size, <>
  <circle cx="11" cy="11" r="7" />
  <path d="m20 20-3.5-3.5" />
</>, 2)

export const MenuIcon = ({ size = 16 }: IconProps) => svg(size, <>
  <path d="M4 6h16" />
  <path d="M4 12h16" />
  <path d="M4 18h16" />
</>, 1.8)

export const CloseIcon = ({ size = 14 }: IconProps) => svg(size, <>
  <path d="M18 6 6 18" />
  <path d="m6 6 12 12" />
</>, 2)

export const CompareIcon = ({ size = 16 }: IconProps) => svg(size, <>
  <path d="M8 3 4 7l4 4" />
  <path d="M4 7h16" />
  <path d="m16 21 4-4-4-4" />
  <path d="M20 17H4" />
</>, 1.8)

export const SunIcon = ({ size = 22 }: IconProps) => svg(size, <>
  <circle cx="12" cy="12" r="4" />
  <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
</>)

export const MoonIcon = ({ size = 22 }: IconProps) => svg(size,
  <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />)

export const SidebarIcon = ({ size = 16 }: IconProps) => svg(size, <>
  <rect width="18" height="18" x="3" y="3" rx="2" />
  <path d="M9 3v18" />
</>, 1.6)

export const AlertIcon = ({ size = 14 }: IconProps) => svg(size, <>
  <circle cx="12" cy="12" r="10" />
  <path d="M12 8v4" />
  <path d="M12 16h.01" />
</>, 2)

export const PlugIcon = ({ size = 14 }: IconProps) => svg(size, <>
  <path d="M12 22v-5" />
  <path d="M9 8V2" />
  <path d="M15 8V2" />
  <path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z" />
</>, 2)

export const CommandIcon = ({ size = 14 }: IconProps) => svg(size,
  <path d="M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3" />, 2)

// The tools' own icons, for the Tools landing cards and rail.

export const MonitorCheckIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <path d="m9 10 2 2 4-4" />
  <rect x="2" y="3" width="20" height="14" rx="2" />
  <path d="M12 17v4" />
  <path d="M8 21h8" />
</>)

export const TerminalIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <path d="m4 17 6-6-6-6" />
  <path d="M12 19h8" />
</>)

export const SlidersIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <path d="M21 4h-7" />
  <path d="M10 4H3" />
  <path d="M21 12h-9" />
  <path d="M8 12H3" />
  <path d="M21 20h-5" />
  <path d="M12 20H3" />
  <path d="M14 2v4" />
  <path d="M8 10v4" />
  <path d="M16 18v4" />
</>)

export const DatabaseIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <ellipse cx="12" cy="5" rx="9" ry="3" />
  <path d="M3 5v14a9 3 0 0 0 18 0V5" />
  <path d="M3 12a9 3 0 0 0 18 0" />
</>)

export const DriveDownloadIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <path d="M12 2v8" />
  <path d="m16 6-4 4-4-4" />
  <rect x="2" y="14" width="20" height="8" rx="2" />
  <path d="M6 18h.01" />
  <path d="M10 18h.01" />
</>)

export const PenToolIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <path d="M15.707 21.293a1 1 0 0 1-1.414 0l-1.586-1.586a1 1 0 0 1 0-1.414l5.586-5.586a1 1 0 0 1 1.414 0l1.586 1.586a1 1 0 0 1 0 1.414z" />
  <path d="m18 13-1.375-6.874a1 1 0 0 0-.746-.776L3.235 2.028a1 1 0 0 0-1.207 1.207L5.35 15.879a1 1 0 0 0 .776.746L13 18" />
  <path d="m2.3 2.3 7.286 7.286" />
  <circle cx="11" cy="11" r="2" />
</>)

export const CpuIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <rect x="4" y="4" width="16" height="16" rx="2" />
  <rect x="9" y="9" width="6" height="6" rx="1" />
  <path d="M15 2v2" />
  <path d="M15 20v2" />
  <path d="M2 15h2" />
  <path d="M2 9h2" />
  <path d="M20 15h2" />
  <path d="M20 9h2" />
  <path d="M9 2v2" />
  <path d="M9 20v2" />
</>)

export const FileCodeIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
  <path d="M14 2v4a2 2 0 0 0 2 2h4" />
  <path d="m10 13-2 2 2 2" />
  <path d="m14 17 2-2-2-2" />
</>)

export const SheetIcon = ({ size = 20 }: IconProps) => svg(size, <>
  <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
  <path d="M14 2v4a2 2 0 0 0 2 2h4" />
  <path d="M8 13h2" />
  <path d="M14 13h2" />
  <path d="M8 17h2" />
  <path d="M14 17h2" />
</>)

// The Copilot agent.
export const SparkleIcon = ({ size = 24 }: IconProps) => svg(size, <>
  <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
  <path d="M20 3v4" />
  <path d="M22 5h-4" />
  <path d="M4 17v2" />
  <path d="M5 18H3" />
</>)

export const FolderIcon = ({ size = 12 }: IconProps) => svg(size,
  <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />,
  2)

export const CheckCircleIcon = ({ size = 14 }: IconProps) => svg(size, <>
  <circle cx="12" cy="12" r="10" />
  <path d="m9 12 2 2 4-4" />
</>, 2)
