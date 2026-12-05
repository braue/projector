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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  deleteRtacProject,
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
  const jobs = useJobs()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement)) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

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
      <TabBar tabs={SHEETS} activeKey={sheet} onSelect={(k) => setSheet(k as Sheet)} />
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
    </section>
  )
}

// --- overview --------------------------------------------------------------------

function useLoad<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const reload = useCallback(async () => {
    setLoading(true)
    try {
      setData(await load())
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(() => {
    reload()
  }, [reload])
  return { data, error, loading, reload }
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
  const { data, error, loading, reload } = useLoad<RtacOverview>(() => fetchRtacOverview(device.id), [device.id])
  const id = data?.id
  const status = data?.status
  const stamp = (iso?: string) => (iso ? formatStamp(Date.parse(iso)) : null)
  return (
    <div className="rtacp-sheet">
      <div className="rtacp-bar">
        {data?.mark && (
          data.changed
            ? <span className="rtacp-flag warn">Changed since loaded {stamp(data.mark.at)}</span>
            : <span className="rtacp-flag ok">Unchanged since loaded {stamp(data.mark.at)}</span>
        )}
        <span className="testnet-spacer" />
        <Button disabled={loading} onClick={reload}>{loading ? <Spinner /> : 'Refresh'}</Button>
      </div>
      {error && <div className="tool-error">{error}</div>}
      {data && (
        <div className="rtacp-columns">
          <Facts rows={[
            ['Model', id?.FID?.Product],
            ['Firmware', id?.FID?.Raw && <span className="mono">{id.FID.Raw}</span>],
            ['Serial', id?.SerialNumber && <span className="mono">{id.SerialNumber}</span>],
            ['BIOS', id?.BIOSVersion],
            ['Hardware', id?.Hardware?.SystemVersion],
            ['Licenses', id?.LicensedFeatures?.map((f) => f.Name).join(', ')],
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
        <span className="testnet-spacer" />
        {at && <span className="dim rtacp-at">{new Date(at).toLocaleTimeString()}</span>}
        <LiveToggle live={!paused} onChange={(on) => setPaused(!on)} />
      </div>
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

function showValue(value: TagValue | undefined): string {
  if (value === undefined) return '…'
  if (value === null) return '—'
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function TagsSheet({ device, project }: { device: BenchDevice; project: string | null }) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<{ symbols: RtacSymbol[]; total: number } | null>(null)
  const search = useAction()
  const [watch, setWatch] = useState<string[]>([])
  const [loaded, setLoaded] = useState(false)
  const [values, setValues] = useState<Map<string, TagValue>>(new Map())
  const [problem, setProblem] = useState<string | null>(null)
  const types = useRef(new Map<string, string | null>())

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

  const find = () => search.run(async () => {
    const r = await fetchRtacSymbols(device.id, query.trim())
    for (const s of r.symbols) types.current.set(s.name, s.type)
    setResults(r)
  })

  return (
    <div className="rtacp-sheet rtacp-tags">
      <div className="rtacp-tags-find">
        <div className="rtacp-bar">
          <TextInput className="ui-input rtacp-search" placeholder="Tag name or pattern" value={query} spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') find()
            }} />
          <Button disabled={search.busy} onClick={find}>{search.busy ? <Spinner /> : 'Search'}</Button>
        </div>
        {search.error && <div className="tool-error">{search.error}</div>}
        {results && (
          <>
            <div className="dim rtacp-at">
              {results.total > results.symbols.length ? `${results.symbols.length} of ${results.total}` : results.total}
            </div>
            <div className="rtacp-list">
              {results.symbols.map((s) => {
                const on = watch.includes(s.name)
                return (
                  <button key={s.name} className={on ? 'rtacp-sym on' : 'rtacp-sym'} title={on ? 'Watching' : 'Watch'}
                    onClick={() => !on && changeWatch([...watch, s.name])}>
                    <span className="rtacp-sym-name mono">{s.name}</span>
                    <span className="dim">{s.type}</span>
                    <span className="rtacp-sym-add">{on ? '✓' : '+'}</span>
                  </button>
                )
              })}
            </div>
          </>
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
            <WatchRow key={name} device={device} name={name} type={types.current.get(name) ?? null}
              value={values.get(name)}
              onWritten={(v) => setValues((current) => new Map(current).set(name, v))}
              onRemove={() => changeWatch(watch.filter((n) => n !== name))} />
          ))}
        </div>
      </div>
    </div>
  )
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
  const bool = typeof value === 'boolean' || /^bool/i.test(type ?? '')
  const numeric = typeof value === 'number' || /int|real|word|byte|time/i.test(type ?? '')
  const writable = value === undefined || value === null || typeof value !== 'object'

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
        {bool && <span className={`testnet-dot ${value === true ? 'ok' : value === false ? '' : 'busy'}`} />}
        <span className="rtacp-sym-name mono" title={name}>{name}</span>
        <span className="rtacp-watch-value mono">{showValue(value)}</span>
        {writable && pending === null && (
          bool ? (
            <span className="rtacp-watch-set">
              <button className="rtacp-mini" onClick={() => ask(true)}>TRUE</button>
              <button className="rtacp-mini" onClick={() => ask(false)}>FALSE</button>
            </span>
          ) : editing ? (
            <span className="rtacp-watch-set">
              <input autoFocus className="ui-input rtacp-watch-input mono" value={draft}
                inputMode={numeric ? 'decimal' : undefined}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitDraft()
                  if (e.key === 'Escape') setEditing(false)
                }} />
              <button className="rtacp-mini" onClick={commitDraft}>Set</button>
            </span>
          ) : (
            <button className="rtacp-mini" onClick={() => {
              setDraft(value === undefined || value === null ? '' : String(value))
              setEditing(true)
            }}>Edit</button>
          )
        )}
        <button className="rtacp-x" title="Stop watching" onClick={onRemove}>✕</button>
      </div>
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
  const { data, error, loading, reload } = useLoad(() => fetchRtacProjects(device.id), [device.id])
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
      <div className="rtacp-bar">
        <span className="rtacp-label">On the RTAC</span>
        <span className="testnet-spacer" />
        <Button disabled={loading} onClick={reload}>{loading ? <Spinner /> : 'Refresh'}</Button>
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
function NetworkSheet({ device, onScan }: { device: BenchDevice; onScan: (scan: TestScan) => void }) {
  const { data, error, loading, reload } = useLoad(() => fetchRtacPorts(device.id), [device.id])
  const [links, setLinks] = useState<Map<string, boolean>>(new Map())
  useEffect(() => {
    fetchRtacNetwork(device.id).then(
      (n) => setLinks(new Map((n.network?.Interfaces ?? []).map((i) => [i.Name, Boolean(i.Link)]))),
      () => {},
    )
  }, [device.id])

  return (
    <div className="rtacp-sheet">
      <div className="rtacp-bar">
        <span className="testnet-spacer" />
        <Button disabled={loading} onClick={reload}>{loading ? <Spinner /> : 'Refresh'}</Button>
      </div>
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
  const { data, reload } = useLoad(() => fetchRtacOverview(device.id), [device.id])
  useOnJobsSettled(jobs, device.id, reload)
  const job = [...jobs].reverse().find((j) => (j.meta?.devices as string[] | undefined)?.includes(device.id)
    && j.meta?.type === 'test-firmware') ?? null
  return (
    <div className="rtacp-sheet">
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

/** Pick an .upg (tree or disk), confirm the list, start the run. */
function FirmwareForm({
  devices,
  current,
  onStarted,
}: {
  devices: string[]
  current: Record<string, string | null | undefined>
  onStarted?: () => void
}) {
  const [source, setSource] = useState<RtacSource | null>(null)
  const start = useAction()
  const jobs = useJobs()
  const inFlight = jobs.some((j) => j.status === 'running' && j.meta?.type === 'test-firmware'
    && (j.meta.devices as string[]).some((d) => devices.includes(d)))
  return (
    <div className="rtacp-firmware">
      <DropZone extensions={['.upg']} disabled={inFlight || start.busy}
        onFile={setSource}
        onEntries={(project, paths) => setSource({ project, path: paths[0] })}>
        {source ? sourceName(source) : 'Drop an .upg'}
      </DropZone>
      {source && (
        <>
          <table className="ui-table rtacp-table rtacp-fw-list">
            <tbody>
              {devices.map((d) => (
                <tr key={d}>
                  <td>{d}</td>
                  <td className="mono">{current[d] === undefined ? '…' : current[d] ?? 'unknown'}</td>
                  <td>→</td>
                  <td className="mono">{sourceName(source)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="rtacp-bar">
            <span className="testnet-spacer" />
            <Button onClick={() => setSource(null)} disabled={start.busy}>Cancel</Button>
            <Button variant="primary" disabled={inFlight || start.busy} onClick={() => start.run(async () => {
              await upgradeRtacFirmware({ devices, source })
              setSource(null)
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
      fetchRtacOverview(d).then(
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
