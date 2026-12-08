// One bench RTAC, opened from its card: a panel over the Test pane with six
// sheets, all through the RTAC's JSON API (backend services/rtac.js).
//
//   Overview     identity, status, and whether the RTAC changed since
//                Projector last loaded a project onto it (its fingerprint)
//   Connections  the running project's connections, re-read every few seconds
//   Tags         search the logic engine; a watch list (kept per RTAC
//                project) followed live; values written after a confirm
//   Projects     the stored .exp files (activate / reload / delete), an .exp
//                dropped from the tree or disk; AcRTAC Upload (the
//                database project exported to an .exp here, then sent) and
//                Read (downloaded, then imported and opened in AcRTAC) —
//                selacrtac never talks to the RTAC itself
//   Network      every port's address and gateway, editable (the network
//                port it is reached through stays locked)
//   Firmware     the firmware now, and an .upg to upgrade it with
//
// Firmware for several RTACs at once is the card menu's (FirmwareModal).

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'

import {
  deleteRtacProject,
  fetchFirmwareReleases,
  fetchRtacConnections,
  fetchRtacNetwork,
  fetchRtacOverview,
  fetchRtacPorts,
  fetchRtacProjects,
  fetchRtacSymbols,
  fetchWatchList,
  readRtacIntoAcrtac,
  uploadRtacDatabaseProject,
  rtacCommand,
  setRtacPortIp,
  saveWatchList,
  upgradeRtacFirmware,
  uploadRtacProject,
  watchRtacSymbols,
  writeRtacSymbol,
  type BenchDevice,
  type FirmwareRelease,
  type RtacConnection,
  type RtacOverview,
  type RtacPort,
  type RtacSource,
  type RtacSymbol,
  type TagValue,
  type TestDeviceState,
  type TestScan,
} from '../api'
import { errorMessage } from '../lib/errors'
import { formatSize, formatStamp } from '../lib/format'
import { useJobs } from '../lib/jobs'
import { saveSettings } from '../lib/settings'
import { useAction } from '../lib/useAction'
import type { ToolJob } from '../types'
import { AcrtacProjectList } from './AcrtacProjectList'
import { BackButton, Button, LiveToggle, Checkbox, DropZone, Modal, Spinner, TabBar, TextInput } from './ui'

type Sheet = 'overview' | 'connections' | 'tags' | 'projects' | 'network' | 'firmware'

const SHEETS: { key: Sheet; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'connections', label: 'Connections' },
  { key: 'tags', label: 'Tags' },
  { key: 'projects', label: 'Projects' },
  { key: 'network', label: 'Network' },
  { key: 'firmware', label: 'Firmware' },
]

const CONNECTIONS_EVERY_MS = 3000

/** A job of `type` about `device` (meta.device, or one of meta.devices),
 *  newest first. */
function jobsFor(jobs: ToolJob[], device: string, types: string[]): ToolJob[] {
  return jobs.filter((j) => types.includes(String(j.meta?.type)) && (j.meta?.device === device
    || (Array.isArray(j.meta?.devices) && (j.meta!.devices as string[]).includes(device)))).reverse()
}

/** What a queued AcRTAC upload or Read says on one RTAC's card. */
export function acrtacStep(job: ToolJob, device: string): string | null {
  const meta = job.meta ?? {}
  if ((meta.type !== 'test-upload' && meta.type !== 'test-read') || job.status !== 'running') return null
  const step = (meta.steps as Record<string, string> | undefined)?.[device]
  if (!step) return null
  const project = (meta.projects as Record<string, string> | undefined)?.[device]
  const tryN = (meta.tries as Record<string, number> | undefined)?.[device]
  const again = tryN ? ` try ${tryN}/3` : ''
  switch (step) {
    case 'queued': return meta.type === 'test-upload' ? 'Upload queued' : 'Read queued'
    case 'exporting': return `Exporting…${again}`
    case 'sending': return project ? `→ ${project}` : 'Sending…'
    case 'activating': return 'Activating…'
    case 'downloading': return '← Reading'
    case 'importing': return `Importing…${again}`
    case 'opening': return 'Opening AcRTAC…'
    case 'done': return meta.type === 'test-upload' ? 'Uploaded ✓' : 'Read ✓'
    case 'failed': return meta.type === 'test-upload' ? 'Upload ✗' : 'Read ✗'
    default: return null
  }
}

/** Re-run `fn` when a job about `device` finishes. */
function useOnJobsSettled(jobs: ToolJob[], device: string, fn: () => void) {
  const settled = useMemo(() => jobs
    .filter((j) => j.status !== 'running' && (j.meta?.device === device
      || (Array.isArray(j.meta?.devices) && (j.meta!.devices as string[]).includes(device))))
    .map((j) => j.id).join(','), [jobs, device])
  const first = useRef(true)
  const call = useRef(fn)
  call.current = fn
  useEffect(() => {
    if (first.current) {
      first.current = false
      return
    }
    call.current()
  }, [settled])
}

function sourceName(source: RtacSource): string {
  return source instanceof File ? source.name : source.path.split('/').pop() ?? source.path
}

export function RtacPanel({
  device,
  state,
  onClose,
  onScan,
}: {
  device: BenchDevice
  state: TestDeviceState | undefined
  onClose: () => void
  onScan: (scan: TestScan) => void
}) {
  const [sheet, setSheet] = useState<Sheet>('overview')
  const [tools, setTools] = useState<HTMLDivElement | null>(null)
  const jobs = useJobs()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement)) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // Overview first (it is what shows), then the other cached sheets behind it,
  // so a tab clicked later is usually already read. Failures are left for
  // the sheet itself to show when it is opened.
  useEffect(() => {
    const quiet = () => {}
    readOverview(device.id).catch(quiet).finally(() => {
      cachedRead(projectsKey(device.id), () => fetchRtacProjects(device.id)).catch(quiet)
      cachedRead(networkKey(device.id), () => readNetwork(device.id)).catch(quiet)
    })
  }, [device.id])

  const running = state?.project?.state === 'running'
  return (
    <section className="rtacp">
      <header className="rtacp-head">
        <BackButton title="Back to the test network (Esc)" onClick={onClose} />
        <div className="rtacp-title">
          <h2>{device.id}</h2>
          <span className="mono dim">{device.networkIp}</span>
          {state?.project && (
            <span className="rtacp-proj">
              <span className={`testnet-dot ${running ? 'ok' : 'warn'}`} />
              {state.project.name}
            </span>
          )}
          {state?.error && <span className="rtacp-proj bad">Unreachable</span>}
        </div>
      </header>
      <div className="rtacp-tabrow">
        <TabBar tabs={SHEETS} activeKey={sheet} onSelect={(k) => setSheet(k as Sheet)} />
        <div className="rtacp-tools" ref={setTools} />
      </div>
      <ToolsSlot.Provider value={tools}>
      <div className="rtacp-body">
        {sheet === 'overview' && <OverviewSheet device={device} state={state} />}
        {sheet === 'connections' && <ConnectionsSheet device={device} />}
        {sheet === 'tags' && <TagsSheet device={device} project={state?.project?.name ?? null} />}
        {sheet === 'projects' && (
          <ProjectsSheet device={device} state={state} jobs={jobs}
            />
        )}
        {sheet === 'network' && <NetworkSheet device={device} onScan={onScan} />}
        {sheet === 'firmware' && <FirmwareSheet device={device} jobs={jobs} />}
      </div>
      </ToolsSlot.Provider>
    </section>
  )
}

// --- overview --------------------------------------------------------------------

// What the RTAC said last, per device and sheet, for as long as the app runs:
// a sheet opened again shows it at once and asks the RTAC only on Refresh
// (or after something Projector did changed it). A read still in flight is
// shared, so a tab clicked mid-prefetch waits on the same request.
type Cached = { data: unknown; at: number }
const cache = new Map<string, Cached>()
const inFlight = new Map<string, Promise<Cached>>()
const listeners = new Map<string, Set<() => void>>()

function cachedRead<T>(key: string, load: () => Promise<T>, force = false): Promise<T> {
  const have = cache.get(key)
  if (have && !force) return Promise.resolve(have.data as T)
  let p = inFlight.get(key)
  if (!p || force) {
    p = load().then((data) => {
      const entry = { data, at: Date.now() }
      cache.set(key, entry)
      for (const fn of listeners.get(key) ?? []) fn()
      return entry
    }).finally(() => {
      if (inFlight.get(key) === p) inFlight.delete(key)
    })
    inFlight.set(key, p)
  }
  return p.then((e) => e.data as T)
}

const overviewKey = (device: string) => `${device}\noverview`
const readOverview = (device: string, force = false) =>
  cachedRead(overviewKey(device), () => fetchRtacOverview(device), force)

/** One cached RTAC read: shown from the cache when there is one, read once
 *  otherwise; `reload` always asks the RTAC. */
function useCached<T>(key: string, load: () => Promise<T>) {
  const subscribe = useCallback((fn: () => void) => {
    const set = listeners.get(key) ?? new Set()
    set.add(fn)
    listeners.set(key, set)
    return () => {
      set.delete(fn)
    }
  }, [key])
  const entry = useSyncExternalStore(subscribe, () => cache.get(key) ?? null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const loadRef = useRef(load)
  loadRef.current = load
  const read = useCallback(async (force: boolean) => {
    setLoading(true)
    try {
      await cachedRead(key, () => loadRef.current(), force)
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [key])
  useEffect(() => {
    if (!cache.has(key)) void read(false)
  }, [key, read])
  const reload = useCallback(() => read(true), [read])
  return { data: (entry?.data ?? null) as T | null, at: entry?.at ?? null, error, loading, reload }
}

/** The right end of the tab row, where the open sheet puts its Refresh. */
const ToolsSlot = createContext<HTMLElement | null>(null)

/** Controls shown at the right end of the tab row. */
function TabTools({ children }: { children: React.ReactNode }) {
  const slot = useContext(ToolsSlot)
  return slot ? createPortal(children, slot) : null
}

/** Refresh, with when the shown data was read, on the tab row. */
function RefreshButton({ at, loading, onClick }: { at: number | null; loading: boolean; onClick: () => void }) {
  return (
    <TabTools>
      {at && <span className="dim rtacp-at" title="Read from the RTAC">{new Date(at).toLocaleTimeString()}</span>}
      <Button disabled={loading} onClick={onClick}>{loading ? <Spinner /> : 'Refresh'}</Button>
    </TabTools>
  )
}

function Facts({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <dl className="rtacp-facts">
      {rows.filter(([, v]) => v !== null && v !== undefined && v !== '').map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  )
}

function Meter({ used, available }: { used?: number; available?: number }) {
  if (used === undefined || available === undefined) return null
  const total = used + available
  const share = total ? used / total : 0
  return (
    <span className="rtacp-meter" title={`${formatSize(used)} of ${formatSize(total)}`}>
      <span className="rtacp-meter-bar"><span style={{ width: `${Math.round(share * 100)}%` }} /></span>
      <span className="mono">{formatSize(used)} / {formatSize(total)}</span>
    </span>
  )
}

function OverviewSheet({ device, state }: { device: BenchDevice; state: TestDeviceState | undefined }) {
  const { data, at, error, loading, reload } = useCached<RtacOverview>(overviewKey(device.id), () => fetchRtacOverview(device.id))
  const id = data?.id
  const status = data?.status
  const stamp = (iso?: string) => (iso ? formatStamp(Date.parse(iso)) : null)
  const licenses = [...new Set((id?.LicensedFeatures ?? []).map((f) => f.Name).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  return (
    <div className="rtacp-sheet">
      <RefreshButton at={at} loading={loading} onClick={reload} />
      {data?.mark && (
        <div className="rtacp-bar">
          {data.changed
            ? <span className="rtacp-flag warn">Changed since loaded {stamp(data.mark.at)}</span>
            : <span className="rtacp-flag ok">Unchanged since loaded {stamp(data.mark.at)}</span>}
        </div>
      )}
      {error && <div className="tool-error">{error}</div>}
      {data && (
        <div className="rtacp-columns">
          <Facts rows={[
            ['Model', id?.FID?.Product],
            ['Firmware', id?.FID?.Raw && <span className="mono">{id.FID.Raw}</span>],
            ['Serial', id?.SerialNumber && <span className="mono">{id.SerialNumber}</span>],
            ['BIOS', id?.BIOSVersion],
            ['Hardware', id?.Hardware?.SystemVersion],
          ]} />
          <Facts rows={[
            ['Project', state?.project?.name],
            ['State', status?.Project?.State],
            ['Station', data.system?.StationName],
            ['Company', data.system?.CompanyName],
            ['Frequency', data.system?.NominalFrequency ? `${data.system.NominalFrequency} Hz` : null],
          ]} />
          <Facts rows={[
            ['Uptime', status?.UpTime],
            ['Booted', stamp(status?.BootTime)],
            ['Time', status?.Time?.Value && `${stamp(status.Time.Value)}${status.Time.Source ? ` · ${status.Time.Source}` : ''}`],
            ['Memory', <Meter used={status?.Memory?.UsedBytes} available={status?.Memory?.AvailableBytes} />],
            ['Storage', <Meter used={status?.Storage?.UsedBytes} available={status?.Storage?.AvailableBytes} />],
            ['RAID', status?.RAID?.Status],
          ]} />
        </div>
      )}
      {licenses.length > 0 && (
        <div className="rtacp-licenses">
          <span className="rtacp-label">Licenses {licenses.length}</span>
          <ul>{licenses.map((name) => <li key={name}>{name}</li>)}</ul>
        </div>
      )}
      {data && Object.keys(data.errors).length > 0 && (
        <div className="rtacp-errors dim">
          {Object.entries(data.errors).map(([k, v]) => <div key={k}>{k}: {v}</div>)}
        </div>
      )}
    </div>
  )
}

// --- connections ---------------------------------------------------------------

const STATUS_ORDER: Record<string, number> = { Offline: 0, Disabled: 1, Online: 2 }

function ConnectionsSheet({ device }: { device: BenchDevice }) {
  const [list, setList] = useState<RtacConnection[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [at, setAt] = useState<number | null>(null)
  const [paused, setPaused] = useState(false)

  useEffect(() => {
    if (paused) return
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      try {
        const { connections } = await fetchRtacConnections(device.id)
        if (stop) return
        setList(connections)
        setError(null)
        setAt(Date.now())
      } catch (err) {
        if (!stop) setError(errorMessage(err))
      }
      if (!stop) timer = setTimeout(tick, CONNECTIONS_EVERY_MS)
    }
    tick()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [device.id, paused])

  const counts = useMemo(() => {
    const c: Record<string, number> = {}
    for (const x of list ?? []) c[x.Status ?? '?'] = (c[x.Status ?? '?'] ?? 0) + 1
    return c
  }, [list])
  const rows = useMemo(() => [...(list ?? [])].sort((a, b) =>
    (STATUS_ORDER[a.Status ?? ''] ?? 3) - (STATUS_ORDER[b.Status ?? ''] ?? 3)), [list])

  return (
    <div className="rtacp-sheet">
      <div className="rtacp-bar">
        {list && ['Online', 'Offline', 'Disabled'].map((s) => (
          <span key={s} className="rtacp-count"><span className={`testnet-dot ${dotFor(s)}`} />{counts[s] ?? 0} {s.toLowerCase()}</span>
        ))}
      </div>
      <TabTools>
        {at && <span className="dim rtacp-at">{new Date(at).toLocaleTimeString()}</span>}
        <LiveToggle live={!paused} onChange={(on) => setPaused(!on)} />
      </TabTools>
      {error && <div className="tool-error">{error}</div>}
      {list && (
        <div className="ui-table-viewport">
          <table className="ui-table rtacp-table">
            <thead>
              <tr>
                <th>Status</th><th>Name</th><th>Model</th><th>Service</th>
                <th className="num">Successes</th><th className="num">Failures</th>
                <th className="num">Sent</th><th className="num">Received</th><th>Egress</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.Name}>
                  <td><span className={`testnet-dot ${dotFor(c.Status)}`} /> {c.Status}</td>
                  <td>{c.Name}</td>
                  <td>{c.Model}</td>
                  <td>{c.Service}</td>
                  <td className="num">{c.MessageCount?.Status?.Successes ?? ''}</td>
                  <td className={(c.MessageCount?.Status?.Failures ?? 0) > 0 ? 'num bad' : 'num'}>{c.MessageCount?.Status?.Failures ?? ''}</td>
                  <td className="num">{c.MessageCount?.Total?.Sent ?? ''}</td>
                  <td className="num">{c.MessageCount?.Total?.Received ?? ''}</td>
                  <td>{(c.Egress ?? []).map((e) => [e.Interface ?? e.Physical, e.Address, e.Port].filter(Boolean).join(' ')).join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {list && !list.length && <div className="pane-message">No connections.</div>}
    </div>
  )
}

function dotFor(status?: string) {
  return status === 'Online' ? 'ok' : status === 'Offline' ? 'bad' : ''
}

// --- tags --------------------------------------------------------------------------

function showValue(value: unknown): string {
  if (value === undefined) return '…'
  if (value === null) return '—'
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

type Field = { path: string; value: unknown }

/** A structured tag's value (an IEC 61850 SPS, MV, ...) as its leaf
 *  fields: "q.validity", "t.value", "instMag.f". */
function fieldsOf(value: unknown, prefix = ''): Field[] {
  if (value === null || typeof value !== 'object') return [{ path: prefix, value }]
  const entries = Array.isArray(value) ? value.map((v, i) => [`[${i}]`, v] as const) : Object.entries(value)
  if (!entries.length) return [{ path: prefix, value: Array.isArray(value) ? '[]' : '{}' }]
  return entries.flatMap(([key, v]) => fieldsOf(v, prefix ? (key.startsWith('[') ? `${prefix}${key}` : `${prefix}.${key}`) : key))
}

// The field that stands for a structured tag's value, in this order.
const HEADLINES = [/^stVal$/, /^general$/, /^(instMag|mag)\.(f|i)$/, /^(instCVal|cVal)\.mag\.(f|i)$/, /^actVal$/, /^ctlVal$/, /^setVal$/, /^[Vv]alue$/]
const headlineOf = (fields: Field[]) => {
  for (const re of HEADLINES) {
    const hit = fields.find((f) => re.test(f.path))
    if (hit) return hit
  }
  return null
}

/** A tag's full name, wrapping after its dots and underscores rather than
 *  cut off: the path dim, its last part in full. */
function TagName({ name }: { name: string }) {
  const cut = name.lastIndexOf('.') + 1
  const pieces = (text: string) => text.split(/(?<=[._])/).flatMap((piece, i) => (i ? [<wbr key={i} />, piece] : [piece]))
  return (
    <span className="rtacp-sym-name mono" title={name}>
      {cut > 0 && <span className="rtacp-sym-path">{pieces(name.slice(0, cut))}</span>}
      {pieces(name.slice(cut))}
    </span>
  )
}

// --- tag tree ----------------------------------------------------------------------

type TagNode = {
  name: string
  path: string
  symbol: RtacSymbol | null
  children: TagNode[]
  /** Tags at or under this node. */
  count: number
}

const byName = (a: TagNode, b: TagNode) =>
  (a.children.length ? 0 : 1) - (b.children.length ? 0 : 1)
  || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })

/** The tags as folders, one level per dot in their names. */
function tagTree(symbols: RtacSymbol[]): TagNode[] {
  const root: TagNode = { name: '', path: '', symbol: null, children: [], count: 0 }
  const index = new Map<string, TagNode>()
  for (const symbol of symbols) {
    let node = root
    let path = ''
    for (const part of symbol.name.split('.')) {
      path = path ? `${path}.${part}` : part
      let next = index.get(path)
      if (!next) {
        next = { name: part, path, symbol: null, children: [], count: 0 }
        index.set(path, next)
        node.children.push(next)
      }
      next.count++
      node = next
    }
    node.symbol = symbol
  }
  const sort = (nodes: TagNode[]) => {
    nodes.sort(byName)
    for (const n of nodes) sort(n.children)
  }
  sort(root.children)
  return root.children
}

/** Every tag at or under a node. */
function tagsUnder(node: TagNode, out: string[] = []): string[] {
  if (node.symbol) out.push(node.symbol.name)
  for (const c of node.children) tagsUnder(c, out)
  return out
}

/** A filter as a test on tag names: words anywhere, `*` any run of
 *  characters, case ignored. */
function tagMatcher(text: string): ((name: string) => boolean) | null {
  const t = text.trim()
  if (!t) return null
  if (!t.includes('*')) {
    const low = t.toLowerCase()
    return (name) => name.toLowerCase().includes(low)
  }
  const re = new RegExp(t.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*'), 'i')
  return (name) => re.test(name)
}

/** Filtered results open their folders up to this many matches; past it
 *  they start closed like the full tree. */
const FILTER_OPEN_MAX = 300
/** Rows drawn at most; the rest wait for a narrower filter or a closed folder. */
const TREE_ROWS_MAX = 1500
/** A folder's "watch all" is offered up to this many tags. */
const WATCH_ALL_MAX = 100
/** The backend follows at most this many tags at once. */
const WATCH_LIMIT = 200

const TREE_INDENT = 18
const treeIndent = (depth: number) =>
  ({ paddingLeft: `${8 + depth * TREE_INDENT}px`, '--depth': depth }) as React.CSSProperties

function TagTree({
  symbols,
  query,
  watch,
  onWatch,
}: {
  symbols: RtacSymbol[]
  query: string
  watch: string[]
  onWatch: (names: string[]) => void
}) {
  const match = useMemo(() => tagMatcher(query), [query])
  const shown = useMemo(() => (match ? symbols.filter((s) => match(s.name)) : symbols), [symbols, match])
  const tree = useMemo(() => tagTree(shown), [shown])
  // Browsing opens folders one by one; a small filtered result starts all
  // open, and clicking closes one.
  const [opened, setOpened] = useState<Set<string>>(new Set())
  const [closed, setClosed] = useState<{ query: string; paths: Set<string> }>({ query: '', paths: new Set() })
  const autoOpen = Boolean(match) && shown.length <= FILTER_OPEN_MAX
  const closedNow = closed.query === query ? closed.paths : new Set<string>()
  const isOpen = (path: string) => (autoOpen ? !closedNow.has(path) : opened.has(path))
  const toggle = (path: string) => {
    if (autoOpen) {
      const next = new Set(closedNow)
      if (!next.delete(path)) next.add(path)
      setClosed({ query, paths: next })
    } else {
      const next = new Set(opened)
      if (!next.delete(path)) next.add(path)
      setOpened(next)
    }
  }
  const watching = useMemo(() => new Set(watch), [watch])

  const rows: { node: TagNode; depth: number }[] = []
  const walk = (nodes: TagNode[], depth: number) => {
    for (const node of nodes) {
      if (rows.length >= TREE_ROWS_MAX) return
      rows.push({ node, depth })
      if (node.children.length && isOpen(node.path)) walk(node.children, depth + 1)
    }
  }
  walk(tree, 0)

  if (!shown.length) return <div className="dim rtacp-at">{match ? 'No match.' : 'No tags.'}</div>
  return (
    <div className="rtacp-tree">
      {rows.map(({ node, depth }) => {
        if (node.children.length) {
          const open = isOpen(node.path)
          const all = node.count <= WATCH_ALL_MAX ? tagsUnder(node).filter((n) => !watching.has(n)) : []
          const fits = all.length > 0 && watch.length + all.length <= WATCH_LIMIT
          return (
            <div key={node.path} className="tree-row rtacp-tree-row" style={treeIndent(depth)} title={node.path}
              onClick={() => toggle(node.path)}>
              <span className="tree-caret">{open ? '▾' : '▸'}</span>
              <span className="rtacp-tree-name mono">{node.name}</span>
              <span className="dim rtacp-tree-count">{node.count}</span>
              <span className="testnet-spacer" />
              {fits && (
                <button className="rtacp-mini rtacp-tree-all" title={`Watch all ${node.count}`}
                  onClick={(e) => {
                    e.stopPropagation()
                    onWatch(all)
                  }}>+ all</button>
              )}
            </div>
          )
        }
        const on = watching.has(node.path)
        return (
          <div key={node.path} className={'tree-row rtacp-tree-row leaf' + (on ? ' on' : '')} style={treeIndent(depth)}
            title={on ? node.path : `Watch ${node.path}`}
            onClick={() => !on && onWatch([node.path])}>
            <span className="tree-caret" />
            <span className="rtacp-tree-name mono">{node.name}</span>
            <span className="testnet-spacer" />
            <span className="dim rtacp-tree-type">{node.symbol?.type}</span>
            <span className="rtacp-sym-add">{on ? '✓' : '+'}</span>
          </div>
        )
      })}
      {rows.length >= TREE_ROWS_MAX && <div className="dim rtacp-at rtacp-tree-more">More below. Filter to narrow.</div>}
    </div>
  )
}

function TagsSheet({ device, project }: { device: BenchDevice; project: string | null }) {
  const [query, setQuery] = useState('')
  // The whole tag list, once per RTAC project; the filter works on it here.
  const tags = useCached(`${device.id}\ntags\n${project ?? ''}`, () => fetchRtacSymbols(device.id, ''))
  const symbols = useMemo(() => tags.data?.symbols ?? [], [tags.data])
  const types = useMemo(() => new Map(symbols.map((s) => [s.name, s.type])), [symbols])
  const [watch, setWatch] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)
  const [values, setValues] = useState<Map<string, TagValue>>(new Map())
  const [problem, setProblem] = useState<string | null>(null)

  // The watch list belongs to the RTAC project; without one it lives only here.
  // Saved only once this project's list has been read, so a failed read
  // never has another project's tags (or none) written over it.
  const [savable, setSavable] = useState<string | null>(null)
  useEffect(() => {
    setLoaded(false)
    setSavable(null)
    if (!project) {
      setLoaded(true)
      return
    }
    setWatch([])
    fetchWatchList(project).then((w) => {
      setWatch(w.tags)
      setSavable(project)
    }, () => {}).finally(() => setLoaded(true))
  }, [project])
  const changeWatch = (next: string[]) => {
    setWatch(next)
    if (project && savable === project) saveWatchList(project, next).catch(() => {})
  }

  const watchKey = watch.join('\n')
  useEffect(() => {
    if (!loaded || !watch.length) return
    setProblem(null)
    return watchRtacSymbols(device.id, watch, {
      values: (vs) => setValues((current) => {
        const next = new Map(current)
        for (const v of vs) next.set(v.name, v.value)
        return next
      }),
      problem: setProblem,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.id, watchKey, loaded])

  return (
    <div className="rtacp-sheet rtacp-tags">
      <RefreshButton at={tags.at} loading={tags.loading} onClick={tags.reload} />
      <div className="rtacp-tags-find">
        <div className="rtacp-bar">
          <TextInput className="ui-input rtacp-search" placeholder="Filter tags" value={query} spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.stopPropagation()
                setQuery('')
              }
            }} />
          <span className="dim rtacp-at">
            {tags.data && (tags.data.total > symbols.length ? `${symbols.length} of ${tags.data.total}` : tags.data.total)}
          </span>
        </div>
        {tags.error && <div className="tool-error">{tags.error}</div>}
        {!tags.data && tags.loading && <Spinner />}
        {tags.data && (
          <TagTree symbols={symbols} query={query} watch={watch}
            onWatch={(names) => changeWatch([...watch, ...names.filter((n) => !watch.includes(n))].slice(0, WATCH_LIMIT))} />
        )}
      </div>
      <div className="rtacp-tags-watch">
        <div className="rtacp-bar">
          <span className="rtacp-label">Watching {watch.length || ''}</span>
          <span className="testnet-spacer" />
          {watch.length > 0 && <Button onClick={() => changeWatch([])}>Clear</Button>}
        </div>
        {problem && <div className="tool-error">{problem}</div>}
        <div className="rtacp-list">
          {watch.map((name) => (
            <WatchRow key={name} device={device} name={name} type={types.get(name) ?? null}
              value={values.get(name)}
              onWritten={(v) => setValues((current) => new Map(current).set(name, v))}
              onRemove={() => changeWatch(watch.filter((n) => n !== name))} />
          ))}
        </div>
      </div>
    </div>
  )
}

/** A structured tag's value as a tree like the tag list: one row per
 *  field, nested parts as folders. The first level starts open. */
function ValueTree({ value, head }: { value: unknown; head: string | null }) {
  const [opened, setOpened] = useState<Set<string>>(new Set())
  const toggle = (path: string) => setOpened((now) => {
    const next = new Set(now)
    if (!next.delete(path)) next.add(path)
    return next
  })
  const rows: React.ReactNode[] = []
  const walk = (node: unknown, prefix: string, depth: number) => {
    const entries = Array.isArray(node) ? node.map((v, i) => [`[${i}]`, v] as const) : Object.entries(node as object)
    for (const entry of entries) {
      let [key, v] = entry as readonly [string, unknown]
      // A group of one field shows as one row: "instMag.f".
      while (v !== null && typeof v === 'object' && Object.keys(v).length === 1) {
        const [k, inner] = Object.entries(v)[0]
        key = Array.isArray(v) ? `${key}[${k}]` : `${key}.${k}`
        v = inner
      }
      const path = prefix ? (key.startsWith('[') ? `${prefix}${key}` : `${prefix}.${key}`) : key
      if (v !== null && typeof v === 'object' && Object.keys(v).length) {
        const isOpen = opened.has(path)
        rows.push(
          <div key={path} className="tree-row rtacp-tree-row" style={treeIndent(depth)} title={path} onClick={() => toggle(path)}>
            <span className="tree-caret">{isOpen ? '▾' : '▸'}</span>
            <span className="rtacp-tree-name mono">{key}</span>
            <span className="dim rtacp-tree-count">{fieldsOf(v).length}</span>
          </div>,
        )
        if (isOpen) walk(v, path, depth + 1)
      } else {
        rows.push(
          <div key={path} className={'tree-row rtacp-tree-row leaf rtacp-value-leaf' + (path === head ? ' head' : '')}
            style={treeIndent(depth)} title={path}>
            <span className="tree-caret" />
            <span className="rtacp-tree-name mono">{key}</span>
            <span className="testnet-spacer" />
            <span className="rtacp-value-text mono">{showValue(v)}</span>
          </div>,
        )
      }
    }
  }
  walk(value, '', 0)
  return <div className="rtacp-tree rtacp-value-tree">{rows}</div>
}

function WatchRow({
  device,
  name,
  type,
  value,
  onWritten,
  onRemove,
}: {
  device: BenchDevice
  name: string
  type: string | null
  value: TagValue | undefined
  onWritten: (value: TagValue) => void
  onRemove: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [pending, setPending] = useState<string | number | boolean | null>(null)
  const write = useAction()
  const [open, setOpen] = useState(false)
  const structured = value !== null && typeof value === 'object'
  const fields = useMemo(() => (structured ? fieldsOf(value) : []), [structured, value])
  const head = structured ? headlineOf(fields) : null
  const shown = structured ? head?.value : value
  const validity = fields.find((f) => f.path === 'q.validity')?.value
  const bool = typeof shown === 'boolean' || (!structured && /^bool/i.test(type ?? ''))
  const numeric = typeof value === 'number' || /int|real|word|byte|time/i.test(type ?? '')
  const writable = !structured
  const ask = (v: string | number | boolean) => {
    write.setError(null)
    setPending(v)
  }
  const commitDraft = () => {
    const text = draft.trim()
    if (numeric) {
      const n = Number(text)
      if (text === '' || !Number.isFinite(n)) return
      ask(n)
    } else ask(draft)
  }
  const confirm = () => write.run(async () => {
    const r = await writeRtacSymbol(device.id, name, pending!)
    onWritten(r.value)
    setPending(null)
    setEditing(false)
  })

  return (
    <div className="rtacp-watch">
      <div className="rtacp-watch-main">
        <span className={bool ? `testnet-dot ${shown === true ? 'ok' : shown === false ? '' : 'busy'}` : undefined} />
        <TagName name={name} />
        <span className="rtacp-watch-set">
          {typeof validity === 'string' && validity.toLowerCase() !== 'good' && (
            <span className="rtacp-flag warn">{validity}</span>
          )}
          {structured && (
            <button className="rtacp-mini" title={type ?? undefined} onClick={() => setOpen((o) => !o)}>
              {open ? '▾' : '▸'} {fields.length} fields
            </button>
          )}
        </span>
        <span className={showValue(shown).length > 24 ? 'rtacp-watch-value mono long' : 'rtacp-watch-value mono'}>
          {structured && !head ? '' : showValue(shown)}
        </span>
        <span className="rtacp-watch-set">
          {writable && pending === null && !editing && (
            bool ? (
              shown === true || shown === false
                ? <button className="rtacp-mini" onClick={() => ask(!shown)}>Set {shown ? 'FALSE' : 'TRUE'}</button>
                : (
                  <>
                    <button className="rtacp-mini" onClick={() => ask(true)}>TRUE</button>
                    <button className="rtacp-mini" onClick={() => ask(false)}>FALSE</button>
                  </>
                )
            ) : (
              <button className="rtacp-mini" onClick={() => {
                setDraft(value === undefined || value === null ? '' : String(value))
                setEditing(true)
              }}>Edit</button>
            )
          )}
        </span>
        <button className="rtacp-x" title="Stop watching" onClick={onRemove}>✕</button>
      </div>
      {editing && pending === null && (
        <div className="rtacp-confirm">
          <input autoFocus className="ui-input rtacp-watch-input mono" value={draft}
            inputMode={numeric ? 'decimal' : undefined}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitDraft()
              if (e.key === 'Escape') setEditing(false)
            }} />
          <Button onClick={commitDraft}>Set</Button>
          <Button onClick={() => setEditing(false)}>Cancel</Button>
        </div>
      )}
      {open && structured && <ValueTree value={value} head={head?.path ?? null} />}
      {pending !== null && (
        <div className="rtacp-confirm">
          <span>Write <b className="mono">{showValue(pending)}</b> to <span className="mono">{name}</span>?</span>
          <Button variant="primary" disabled={write.busy} onClick={confirm}>{write.busy ? <Spinner /> : 'Write'}</Button>
          <Button disabled={write.busy} onClick={() => setPending(null)}>Cancel</Button>
        </div>
      )}
      {write.error && <div className="tool-error">{write.error}</div>}
    </div>
  )
}

// --- projects ------------------------------------------------------------------

function ProjectsSheet({
  device,
  state,
  jobs,
}: {
  device: BenchDevice
  state: TestDeviceState | undefined
  jobs: ToolJob[]
}) {
  const { data, at, error, loading, reload } = useCached(projectsKey(device.id),() => fetchRtacProjects(device.id))
  useOnJobsSettled(jobs, device.id, reload)
  const [activate, setActivate] = useState(true)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [chosen, setChosen] = useState<string | null>(null)
  const act = useAction()
  const running = state?.project?.name ?? data?.running ?? null
  const busy = jobsFor(jobs, device.id, ['test-upload', 'test-command', 'test-read']).some((j) => j.status === 'running')

  const send = (source: RtacSource) => act.run(() =>
    uploadRtacProject({ device: device.id, source, activate }))

  return (
    <div className="rtacp-sheet">
      <RefreshButton at={at} loading={loading} onClick={reload} />
      <div className="rtacp-bar">
        <span className="rtacp-label">On the RTAC</span>
      </div>
      {error && <div className="tool-error">{error}</div>}
      {act.error && <div className="tool-error">{act.error}</div>}
      {data && (
        <div className="rtacp-files">
          {data.files.map((file) => {
            const stem = file.replace(/\.exp$/i, '')
            const isRunning = stem === running
            return (
              <div key={file} className={isRunning ? 'rtacp-file running' : 'rtacp-file'}>
                {isRunning && <span className="testnet-dot ok" />}
                <span className="rtacp-file-name mono">{file}</span>
                <span className="testnet-spacer" />
                {confirmDelete === file ? (
                  <>
                    <span>Delete?</span>
                    <Button variant="primary" onClick={() => act.run(async () => {
                      await deleteRtacProject(device.id, file)
                      setConfirmDelete(null)
                      await reload()
                    })}>Delete</Button>
                    <Button onClick={() => setConfirmDelete(null)}>Cancel</Button>
                  </>
                ) : isRunning ? (
                  <Button disabled={busy} onClick={() => act.run(() =>
                    rtacCommand({ device: device.id, file, command: 'Reload' }))}>Reload</Button>
                ) : (
                  <>
                    <Button disabled={busy} onClick={() => act.run(() =>
                      rtacCommand({ device: device.id, file, command: 'Activate' }))}>Activate</Button>
                    <Button onClick={() => setConfirmDelete(file)}>Delete</Button>
                  </>
                )}
              </div>
            )
          })}
          {!data.files.length && <div className="dim">None.</div>}
        </div>
      )}

      <div className="rtacp-section">
        <DropZone extensions={['.exp']} disabled={busy}
          onFile={(file) => send(file)}
          onEntries={(project, paths) => send({ project, path: paths[0] })}>
          Drop an .exp
        </DropZone>
        <label className="rtacp-check">
          <Checkbox checked={activate} onChange={setActivate} />
          Activate
        </label>
      </div>

      <div className="rtacp-section">
        <span className="rtacp-label">AcRTAC</span>
        <Button className={picking ? 'on' : undefined} disabled={busy} onClick={() => setPicking(!picking)}>Upload</Button>
        <Button disabled={busy} onClick={() => act.run(() => readRtacIntoAcrtac({ device: device.id }))}>Read</Button>
      </div>
      {picking && (
        <div className="rtacp-acrtac">
          <AcrtacProjectList mode="single" autoFocus
            current={running}
            selected={chosen}
            onPick={setChosen} />
          <div className="testnet-upload-bar">
            <Button variant="primary" disabled={!chosen} onClick={() => {
              if (!chosen) return
              setPicking(false)
              act.run(() => uploadRtacDatabaseProject({ device: device.id, project: chosen, activate }))
            }}>{activate ? 'Upload and activate' : 'Upload'}</Button>
          </div>
        </div>
      )}

    </div>
  )
}

// --- network ---------------------------------------------------------------------

/** Every port's address and gateway, editable; the port Projector reaches the
 *  RTAC through is shown but locked. Link state rides along from the API
 *  when it answers. */
const networkKey = (device: string) => `${device}\nnetwork`
const projectsKey = (device: string) => `${device}\nprojects`

/** Port addresses (web pages) and link state (API), read side by side; no
 *  link state is no failure. */
async function readNetwork(device: string) {
  const [ports, network] = await Promise.all([
    fetchRtacPorts(device),
    fetchRtacNetwork(device).catch(() => null),
  ])
  const links: [string, boolean][] = (network?.network?.Interfaces ?? []).map((i) => [i.Name, Boolean(i.Link)])
  return { ...ports, links }
}

function NetworkSheet({ device, onScan }: { device: BenchDevice; onScan: (scan: TestScan) => void }) {
  const { data, at, error, loading, reload } = useCached(networkKey(device.id), () => readNetwork(device.id))
  const links = useMemo(() => new Map(data?.links ?? []), [data])

  return (
    <div className="rtacp-sheet">
      <RefreshButton at={at} loading={loading} onClick={reload} />
      {error && <div className="tool-error">{error}</div>}
      {data && (
        <div className="rtacp-ports">
          <div className="rtacp-port head">
            <span>Port</span><span>Address</span><span>Gateway</span><span />
          </div>
          {data.interfaces.map((port) => (
            <PortRow key={port.name} device={device} port={port} link={links.get(port.name)}
              locked={port.ipv4?.split('/')[0] === data.reachedAt}
              onSaved={(scan) => {
                if (scan) onScan(scan)
                reload()
              }} />
          ))}
        </div>
      )}
    </div>
  )
}

function PortRow({
  device,
  port,
  link,
  locked,
  onSaved,
}: {
  device: BenchDevice
  port: RtacPort
  link: boolean | undefined
  locked: boolean
  onSaved: (scan: TestScan | null) => void
}) {
  const [ip, setIp] = useState(port.ipv4 ?? '')
  const [gateway, setGateway] = useState(port.gateway ?? '')
  const save = useAction()
  useEffect(() => {
    setIp(port.ipv4 ?? '')
    setGateway(port.gateway ?? '')
  }, [port.ipv4, port.gateway])
  const changed = ip.trim() !== (port.ipv4 ?? '') || gateway.trim() !== (port.gateway ?? '')
  const commit = () => {
    if (!changed || !ip.trim() || save.busy) return
    save.run(async () => {
      const r = await setRtacPortIp({ device: device.id, name: port.name, ip: ip.trim(), gateway: gateway.trim() })
      onSaved(r.scan)
    })
  }
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') commit()
    if (e.key === 'Escape') {
      setIp(port.ipv4 ?? '')
      setGateway(port.gateway ?? '')
    }
  }
  return (
    <>
      <div className={'rtacp-port' + (port.enabled === false ? ' off' : '')}>
        <span className="rtacp-port-name">
          <span className={`testnet-dot ${link ? 'ok' : ''}`} title={link === undefined ? undefined : link ? 'Link up' : 'Link down'} />
          {port.name}
        </span>
        <input className="ui-input mono" value={ip} spellCheck={false} disabled={locked || save.busy}
          placeholder="A.B.C.D/24"
          onChange={(e) => setIp(e.target.value)} onKeyDown={keys} />
        <input className="ui-input mono" value={gateway} spellCheck={false} disabled={locked || save.busy}
          onChange={(e) => setGateway(e.target.value)} onKeyDown={keys} />
        {locked ? (
          <span className="dim rtacp-port-lock" title="Projector reaches the RTAC through this port">Network</span>
        ) : (
          <Button disabled={!changed || !ip.trim() || save.busy} onClick={commit}>{save.busy ? <Spinner /> : 'Set'}</Button>
        )}
      </div>
      {save.error && <div className="tool-error rtacp-port-error">{save.error}</div>}
    </>
  )
}

// --- firmware --------------------------------------------------------------------

/** Where a firmware job stands for one device. */
export function firmwareStep(job: ToolJob, device: string): string | null {
  const meta = job.meta ?? {}
  if (meta.type !== 'test-firmware' || !(meta.devices as string[] | undefined)?.includes(device)) return null
  if ((meta.done as string[] | undefined)?.includes(device)) return job.status === 'running' ? 'Firmware ✓' : null
  if ((meta.failed as string[] | undefined)?.includes(device)) return job.status === 'running' ? 'Firmware ✗' : null
  if (job.status !== 'running') return null
  if (meta.current === device) {
    const line = [...job.log].reverse().find((l) => l.startsWith(`${device}:`)) ?? ''
    return /restarting/.test(line) ? 'Restarting…' : /upgrading/.test(line) ? 'Upgrading…' : 'Staging firmware…'
  }
  return 'Firmware queued'
}

function FirmwareSheet({ device, jobs }: { device: BenchDevice; jobs: ToolJob[] }) {
  const { data, at, loading, reload } = useCached<RtacOverview>(overviewKey(device.id), () => fetchRtacOverview(device.id))
  useOnJobsSettled(jobs, device.id, reload)
  const job = [...jobs].reverse().find((j) => (j.meta?.devices as string[] | undefined)?.includes(device.id)
    && j.meta?.type === 'test-firmware') ?? null
  return (
    <div className="rtacp-sheet">
      <RefreshButton at={at} loading={loading} onClick={() => {
        void reload()
        void readReleases(true).catch(() => {})
      }} />
      <Facts rows={[['Firmware', <span className="mono">{data?.id?.FID?.Raw ?? '…'}</span>]]} />
      <FirmwareForm devices={[device.id]} current={{ [device.id]: data?.id?.FID?.Raw ?? null }} />
      {job && <JobLog job={job} />}
    </div>
  )
}

function JobLog({ job }: { job: ToolJob }) {
  return (
    <div className="rtacp-joblog">
      <div className="rtacp-bar">
        <span className="rtacp-joblabel">{job.label}</span>
        {job.status === 'running' && <Spinner />}
        {job.status === 'running' && job.progress !== null && <span className="dim">{Math.round(job.progress * 100)}%</span>}
        {job.status === 'done' && <span className="rtacp-flag ok">Done</span>}
        {job.status === 'error' && <span className="rtacp-flag warn">Failed</span>}
      </div>
      <pre className="rtacp-log mono">{job.log.join('\n')}</pre>
      {job.error && <div className="tool-error">{job.error}</div>}
    </div>
  )
}

// --- firmware library ----------------------------------------------------------------

type Fid = { model: string; label: string }

/** Model (between "SEL-" and "-R") and R-V label out of a FID
 *  (SEL-3530-4-R151-V2-Z…-D…); null when it isn't one. Matches backend
 *  lib/firmwareReleases.js. */
function parseFid(text: string | null | undefined): Fid | null {
  const m = /^SEL-(.+?)-R(\d+)-V(\d+)/i.exec(String(text ?? '').trim())
  return m ? { model: m[1].toUpperCase(), label: `R${m[2]}-V${m[3]}` } : null
}

/** The library folder (model) a device's model takes its files from: the
 *  same name, else the longest one it starts with ("3532-N" → 3532). */
function modelFolder(models: Iterable<string>, model: string): string | null {
  let best: string | null = null
  for (const m of models) {
    const have = m.toUpperCase()
    if (have === model) return m
    if (model.startsWith(`${have}-`) && (!best || have.length > best.length)) best = m
  }
  return best
}

function releaseFits(r: FirmwareRelease, fid: Fid | null, models: Set<string>): boolean {
  return Boolean(fid && r.model === modelFolder(models, fid.model))
}

const RELEASES_KEY = 'firmware-releases'
const readReleases = (force = false) => cachedRead(RELEASES_KEY, fetchFirmwareReleases, force)

type FirmwareChoice = { release: string } | { source: RtacSource }

/** Pick a release from the library (or drop an .upg), confirm the list,
 *  start the run. A release sends each RTAC its own model's file. */
function FirmwareForm({
  devices,
  current,
  onStarted,
}: {
  devices: string[]
  current: Record<string, string | null | undefined>
  onStarted?: () => void
}) {
  const library = useCached(RELEASES_KEY, fetchFirmwareReleases)
  const [choice, setChoice] = useState<FirmwareChoice | null>(null)
  const [editingRoot, setEditingRoot] = useState<string | null>(null)
  const start = useAction()
  const jobs = useJobs()
  const inFlight = jobs.some((j) => j.status === 'running' && j.meta?.type === 'test-firmware'
    && (j.meta.devices as string[]).some((d) => devices.includes(d)))

  const fids = useMemo(() => Object.fromEntries(devices.map((d) => [d, parseFid(current[d])])), [devices, current])
  const known = useMemo(() => Object.values(fids).filter((f): f is Fid => Boolean(f)), [fids])
  // One row per R-V label (newest build), for the models these RTACs are;
  // every release when none of their firmware is known yet.
  const allModels = useMemo(() => new Set((library.data?.releases ?? []).map((r) => r.model)), [library.data])
  const rows = useMemo(() => {
    const seen = new Set<string>()
    return (library.data?.releases ?? []).filter((r) => {
      if (known.length && !known.some((f) => releaseFits(r, f, allModels))) return false
      if (seen.has(r.label)) return false
      seen.add(r.label)
      return true
    })
  }, [library.data, known, allModels])
  const models = new Set(rows.map((r) => r.model))
  const runningLabels = new Set(known.map((f) => f.label))

  /** The file each RTAC would get, or null when the library has none for it. */
  const target = (d: string): string | null => {
    if (!choice) return null
    if ('source' in choice) return sourceName(choice.source)
    const fid = fids[d]
    return (library.data?.releases ?? []).find((r) => r.label === choice.release && releaseFits(r, fid, allModels))?.name ?? null
  }
  const blocked = choice !== null && devices.some((d) => !target(d))

  const saveRoot = async (value: string) => {
    setEditingRoot(null)
    await saveSettings({ firmwareReleasesDir: value.trim() })
    await library.reload()
  }

  return (
    <div className="rtacp-firmware">
      <div className="rtacp-bar">
        <span className="rtacp-label">Releases</span>
        {editingRoot === null ? (
          <button className="rtacp-fw-root mono dim" title="Change folder" onClick={() => setEditingRoot(library.data?.root ?? '')}>
            {library.data?.root ?? '…'}
          </button>
        ) : (
          <TextInput autoFocus className="ui-input mono rtacp-fw-root-input" value={editingRoot} spellCheck={false}
            onChange={(e) => setEditingRoot(e.target.value)}
            onBlur={() => setEditingRoot(null)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void saveRoot(editingRoot)
              if (e.key === 'Escape') {
                e.stopPropagation()
                setEditingRoot(null)
              }
            }} />
        )}
        {library.loading && <Spinner />}
      </div>
      {library.data?.error && <div className="dim rtacp-at">{library.data.error}</div>}
      {library.error && <div className="tool-error">{library.error}</div>}
      {rows.length > 0 && (
        <div className="rtacp-releases">
          {rows.map((r) => {
            const picked = choice !== null && 'release' in choice && choice.release === r.label
            return (
              <button key={r.label} className={'rtacp-release' + (picked ? ' on' : '')}
                disabled={inFlight || start.busy}
                title={r.name}
                onClick={() => setChoice(picked ? null : { release: r.label })}>
                <span className="mono rtacp-release-label">{r.label}</span>
                {models.size > 1 && <span className="dim">{r.model}</span>}
                <span className="testnet-spacer" />
                {runningLabels.has(r.label) && <span className="rtacp-flag ok">Running</span>}
                {r.date && <span className="dim mono">{r.date}</span>}
              </button>
            )
          })}
        </div>
      )}
      {library.data && !library.data.error && !rows.length && <div className="dim rtacp-at">No releases for this model.</div>}

      <DropZone extensions={['.upg']} disabled={inFlight || start.busy}
        onFile={(file) => setChoice({ source: file })}
        onEntries={(project, paths) => setChoice({ source: { project, path: paths[0] } })}>
        {choice && 'source' in choice ? sourceName(choice.source) : 'Or drop an .upg'}
      </DropZone>

      {choice && (
        <>
          <table className="ui-table rtacp-table rtacp-fw-list">
            <tbody>
              {devices.map((d) => {
                const to = target(d)
                return (
                  <tr key={d}>
                    <td>{d}</td>
                    <td className="mono">{current[d] === undefined ? '…' : current[d] ?? 'unknown'}</td>
                    <td>→</td>
                    <td className={to ? 'mono' : 'bad'}>{to ?? `No ${'release' in choice ? choice.release : ''} for this model`}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="rtacp-bar">
            <span className="testnet-spacer" />
            <Button onClick={() => setChoice(null)} disabled={start.busy}>Cancel</Button>
            <Button variant="primary" disabled={inFlight || start.busy || blocked} onClick={() => start.run(async () => {
              await upgradeRtacFirmware('release' in choice ? { devices, release: choice.release } : { devices, source: choice.source })
              setChoice(null)
              onStarted?.()
            })}>
              {start.busy ? <Spinner /> : devices.length > 1 ? `Upgrade ${devices.length} RTACs` : 'Upgrade'}
            </Button>
          </div>
        </>
      )}
      {start.error && <div className="tool-error">{start.error}</div>}
    </div>
  )
}

/** The card menu's firmware upgrade: one or several RTACs, in turn. */
export function FirmwareModal({
  devices,
  onClose,
}: {
  devices: string[]
  onClose: () => void
}) {
  const [current, setCurrent] = useState<Record<string, string | null | undefined>>({})
  useEffect(() => {
    for (const d of devices) {
      readOverview(d).then(
        (o) => setCurrent((c) => ({ ...c, [d]: o.id?.FID?.Raw ?? null })),
        () => setCurrent((c) => ({ ...c, [d]: null })),
      )
    }
  }, [devices])
  return (
    <Modal title={devices.length > 1 ? `Firmware · ${devices.length} RTACs` : `Firmware · ${devices[0]}`}
      onClose={onClose} className="rtacp-fw-modal">
      <FirmwareForm devices={devices} current={current} onStarted={onClose} />
    </Modal>
  )
}
