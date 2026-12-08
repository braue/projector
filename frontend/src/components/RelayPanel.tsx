// One bench relay, opened from its card: a panel over the Test pane, read
// over Telnet (backend services/relay.js). Reads log in at level 1; the
// Command tab can go higher. The relay's own text is shown as it prints it —
// models lay their reports out differently.
//
//   Overview   ID (model, firmware, part number, serial), a summary of the
//              settings (IDs, active group, ratios, Ethernet ports), and STA
//   Settings   any settings class as a searchable table
//   Metering   MET, re-read every few seconds
//   Targets    TAR
//   Events     HIS; any event's CEV report saved as a row that drags onto
//              a tree folder
//   SER        the sequential events record
//   Command    a terminal: any command (2AC / BAC raise the level), answers
//              to the relay's questions, a password masked

import { Fragment, useEffect, useMemo, useRef, useState } from 'react'

import {
  fetchJob,
  fetchRelayOverview,
  fetchRelaySettings,
  fetchRelaySummary,
  readRelay,
  readRelaySummary,
  relayCommand,
  saveRelayEvent,
  type BenchDevice,
  type RelayOverview,
  type RelayRead,
  type RelaySetting,
  type RelaySummary,
  type TestDeviceState,
} from '../api'
import { errorMessage } from '../lib/errors'
import { useJobs } from '../lib/jobs'
import { setToolOutputDrag } from '../lib/treeDrag'
import { useAction } from '../lib/useAction'
import { BackButton, Button, LiveToggle, Spinner, TabBar, TextInput } from './ui'

type Sheet = 'overview' | 'settings' | 'met' | 'tar' | 'his' | 'ser' | 'command'

const SHEETS: { key: Sheet; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'settings', label: 'Settings' },
  { key: 'met', label: 'Metering' },
  { key: 'tar', label: 'Targets' },
  { key: 'his', label: 'Events' },
  { key: 'ser', label: 'SER' },
  { key: 'command', label: 'Command' },
]

const METER_EVERY_MS = 3000

export function RelayPanel({
  device,
  state,
  onClose,
}: {
  device: BenchDevice
  state: TestDeviceState | undefined
  onClose: () => void
}) {
  const [sheet, setSheet] = useState<Sheet>('overview')

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !(e.target instanceof HTMLInputElement)) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <section className="rtacp">
      <header className="rtacp-head">
        <BackButton title="Back to the test network (Esc)" onClick={onClose} />
        <div className="rtacp-title">
          <h2>{device.id}</h2>
          <span className="mono dim">{device.networkIp}</span>
          {state?.model && (
            <span className="rtacp-proj">
              <span className="testnet-dot ok" />
              {state.model}
            </span>
          )}
          {state?.error && <span className="rtacp-proj bad">Unreachable</span>}
        </div>
      </header>
      <div className="rtacp-tabrow">
        <TabBar tabs={SHEETS} activeKey={sheet} onSelect={(k) => setSheet(k as Sheet)} />
      </div>
      <div className="rtacp-body">
        {sheet === 'overview' && <OverviewSheet device={device} />}
        {sheet === 'settings' && <SettingsSheet device={device} />}
        {sheet === 'met' && <TextSheet device={device} what="met" every={METER_EVERY_MS} />}
        {sheet === 'tar' && <TextSheet device={device} what="tar" />}
        {sheet === 'his' && <EventsSheet device={device} />}
        {sheet === 'ser' && <TextSheet device={device} what="ser" />}
        {sheet === 'command' && <CommandSheet device={device} />}
      </div>
    </section>
  )
}

function OverviewSheet({ device }: { device: BenchDevice }) {
  const [data, setData] = useState<RelayOverview | null>(null)
  const [summary, setSummary] = useState<RelaySummary | null>(null)
  const load = useAction()
  const sets = useAction()
  const readSettings = () => sets.run(async () => setSummary(await readRelaySummary(device.id)))
  const reload = () => load.run(async () => setData(await fetchRelayOverview(device.id)))
  useEffect(() => {
    reload()
    // The summary is kept between visits; read it from the relay the first time.
    fetchRelaySummary(device.id).then((s) => {
      if (s) setSummary(s)
      else readSettings()
    }, () => {
      readSettings()
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.id])
  const fromSettings: [string, string | null | undefined][] = summary ? [
    ['Relay ID', summary.rid],
    ['Terminal ID', summary.tid],
    ['Active group', summary.group],
    ...Object.entries(summary.ratios).map(([k, v]) => [k, v] as [string, string]),
  ] : []
  const rows: [string, string | null | undefined][] = data ? [
    ['Model', data.model],
    ['Firmware', data.fid],
    ['Part number', data.partNumber],
    ['Serial', data.serial],
    ['Device ID', data.deviceId],
    ['Boot FID', data.fields.BFID],
    ['Config', data.fields.CONFIG],
  ] : []
  return (
    <div className="rtacp-sheet">
      <div className="rtacp-bar">
        <span className="testnet-spacer" />
        {summary && <span className="dim rtacp-at" title="Settings last read">{new Date(summary.at).toLocaleString()}</span>}
        <Button disabled={sets.busy} onClick={readSettings}>{sets.busy ? <Spinner /> : 'Read settings'}</Button>
        <Button disabled={load.busy} onClick={reload}>{load.busy ? <Spinner /> : 'Refresh'}</Button>
      </div>
      {load.error && <div className="tool-error">{load.error}</div>}
      {sets.error && <div className="tool-error">{sets.error}</div>}
      {(data || summary) && (
        <dl className="rtacp-facts">
          {[...rows, ...fromSettings].filter(([, v]) => v).map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd className="mono">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {summary && summary.ports.length > 0 && (
        <table className="ui-table rtacp-table relayp-ports">
          <thead>
            <tr><th>Port</th><th>Address</th><th>Subnet</th><th>Gateway</th><th>Protocol</th></tr>
          </thead>
          <tbody>
            {summary.ports.map((p) => (
              <tr key={p.port}>
                <td>{p.port}</td>
                <td className="mono">{p.ip}</td>
                <td className="mono">{p.subnet ?? '—'}</td>
                <td className="mono">{p.gateway || '—'}</td>
                <td>{p.protocol ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data && <pre className="relayp-text mono">{data.status}</pre>}
    </div>
  )
}

const CLASSES: { key: string; label: string }[] = [
  { key: '', label: 'Active group' },
  { key: 'G', label: 'Global' },
  ...['1', '2', '3', '4', '5', '6'].map((n) => ({ key: n, label: `Group ${n}` })),
  ...['1', '2', '3', '4', '5', 'F'].map((n) => ({ key: `P${n}`, label: `Port ${n}` })),
  { key: 'L1', label: 'Logic' },
  { key: 'R', label: 'Report' },
  { key: 'F', label: 'Front panel' },
]

/** One settings class at a time, as a searchable table. */
function SettingsSheet({ device }: { device: BenchDevice }) {
  const [cls, setCls] = useState('')
  const [rows, setRows] = useState<RelaySetting[] | null>(null)
  const [query, setQuery] = useState('')
  const [nonce, setNonce] = useState(0)
  const load = useAction()
  useEffect(() => {
    setRows(null)
    load.run(async () => setRows((await fetchRelaySettings(device.id, cls)).settings))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.id, cls, nonce])
  const q = query.trim().toLowerCase()
  const shown = (rows ?? []).filter((r) => !q || r.key.toLowerCase().includes(q) || r.value.toLowerCase().includes(q))
  return (
    <div className="rtacp-sheet">
      <div className="testnet-filters relayp-classes">
        {CLASSES.map((c) => (
          <button key={c.key} className={cls === c.key ? 'testnet-chip on' : 'testnet-chip'} onClick={() => setCls(c.key)}>
            {c.label}
          </button>
        ))}
      </div>
      <div className="rtacp-bar">
        <TextInput className="ui-input rtacp-search" value={query} placeholder="Search" spellCheck={false}
          onChange={(e) => setQuery(e.target.value)} />
        <Button disabled={load.busy} onClick={() => setNonce((n) => n + 1)}>{load.busy ? <Spinner /> : 'Refresh'}</Button>
      </div>
      {load.error && <div className="tool-error">{load.error}</div>}
      {rows && (
        <table className="ui-table rtacp-table relayp-settings">
          <tbody>
            {shown.map((r, i) => (
              <Fragment key={`${r.section}-${r.key}-${i}`}>
                {(i === 0 || shown[i - 1].section !== r.section) && r.section && (
                  <tr className="relayp-section"><td colSpan={2}>{r.section}</td></tr>
                )}
                <tr>
                  <td className="mono relayp-key">{r.key}</td>
                  <td className="mono">{r.value}</td>
                </tr>
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      {rows && !shown.length && <div className="pane-message dim">{q ? 'No match' : 'No settings'}</div>}
      {!rows && load.busy && <div className="pane-message"><Spinner /></div>}
    </div>
  )
}

/** One report as the relay prints it; `every` re-reads it on a timer. */
function TextSheet({ device, what, every }: { device: BenchDevice; what: RelayRead; every?: number }) {
  const [text, setText] = useState<string | null>(null)
  const [at, setAt] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [paused, setPaused] = useState(false)
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (paused && nonce === 0) return
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const tick = async () => {
      setBusy(true)
      try {
        const r = await readRelay(device.id, what)
        if (stop) return
        setText(r.text)
        setAt(r.at)
        setError(null)
      } catch (err) {
        if (!stop) setError(errorMessage(err))
      } finally {
        if (!stop) setBusy(false)
      }
      if (!stop && every && !paused) timer = setTimeout(tick, every)
    }
    tick()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [device.id, what, every, paused, nonce])

  return (
    <div className="rtacp-sheet">
      <div className="rtacp-bar">
        <span className="testnet-spacer" />
        {at && <span className="dim rtacp-at">{new Date(at).toLocaleTimeString()}</span>}
        {every ? (
          <LiveToggle live={!paused} onChange={(on) => setPaused(!on)} />
        ) : (
          <Button disabled={busy} onClick={() => setNonce((n) => n + 1)}>{busy ? <Spinner /> : 'Refresh'}</Button>
        )}
      </div>
      {error && <div className="tool-error">{error}</div>}
      {text !== null && <pre className="relayp-text mono">{text}</pre>}
      {text === null && busy && <div className="pane-message"><Spinner /></div>}
    </div>
  )
}

interface SavedEvent {
  tool: string
  run: string
  path: string
  name: string
}

/** HIS, with each numbered line's report savable (CEV n). */
function EventsSheet({ device }: { device: BenchDevice }) {
  const [text, setText] = useState<string | null>(null)
  const load = useAction()
  const save = useAction()
  const jobs = useJobs()
  const [files, setFiles] = useState<Map<number, SavedEvent>>(new Map())
  const reload = () => load.run(async () => setText((await readRelay(device.id, 'his')).text))
  useEffect(() => {
    reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [device.id])

  const lines = useMemo(() => (text ?? '').split('\n'), [text])
  const eventJobs = jobs.filter((j) => j.meta?.type === 'relay-event' && j.meta?.device === device.id)
  const fetched = useRef(new Set<string>())
  useEffect(() => {
    for (const j of eventJobs) {
      if (j.status !== 'done' || fetched.current.has(j.id)) continue
      fetched.current.add(j.id)
      fetchJob(j.id).then((full) => setFiles((m) => new Map(m).set(Number(j.meta!.event), full.result as SavedEvent)), () => {})
    }
  }, [eventJobs])

  return (
    <div className="rtacp-sheet">
      <div className="rtacp-bar">
        <span className="testnet-spacer" />
        <Button disabled={load.busy} onClick={reload}>{load.busy ? <Spinner /> : 'Refresh'}</Button>
      </div>
      {load.error && <div className="tool-error">{load.error}</div>}
      {save.error && <div className="tool-error">{save.error}</div>}
      {text !== null && (
        <div className="relayp-events mono">
          {lines.map((line, i) => {
            const n = /^\s*(\d+)\s/.exec(line)?.[1]
            const event = n ? Number(n) : null
            const job = event === null ? null : eventJobs.findLast((j) => j.meta?.event === event)
            const file = event === null ? null : files.get(event)
            return (
              <div key={i} className={event === null ? 'relayp-line' : 'relayp-line event'}>
                <span className="relayp-line-text">{line || ' '}</span>
                {event !== null && (
                  job?.status === 'running' ? <Spinner />
                    : file ? (
                      <span className="rtacp-pulled" draggable title="Drag onto a project folder"
                        onDragStart={(e) => setToolOutputDrag(e, file)}>{file.name}</span>
                    ) : (
                      <button className="rtacp-mini" onClick={() => save.run(() => saveRelayEvent({ device: device.id, event }))}>
                        Save report
                      </button>
                    )
                )}
                {job?.status === 'error' && <span className="tool-error">{job.error}</span>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function CommandSheet({ device }: { device: BenchDevice }) {
  const [line, setLine] = useState('')
  const [log, setLog] = useState<{ typed: string; text: string; failed?: boolean }[]>([])
  const [history, setHistory] = useState<string[]>([])
  const [back, setBack] = useState(-1)
  const [busy, setBusy] = useState(false)
  const [prompt, setPrompt] = useState('=>')
  const [asking, setAsking] = useState<'password' | 'text' | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' })
  }, [log])

  const send = async () => {
    const command = line.trim()
    if ((!command && !asking) || busy) return
    const answering = asking
    setBusy(true)
    setLine('')
    setBack(-1)
    if (!answering) setHistory((h) => [command, ...h.filter((x) => x !== command)].slice(0, 50))
    // An answer is shown after the question; a password never.
    const typed = answering === 'password' ? '' : answering ? command : `${prompt}${command}`
    try {
      const r = await relayCommand(device.id, command, Boolean(answering))
      setLog((l) => [...l, { typed, text: r.text }])
      setAsking(r.asking)
      if (r.prompt) setPrompt(r.prompt)
    } catch (err) {
      setLog((l) => [...l, { typed, text: errorMessage(err), failed: true }])
      // A failure ends the question; a closed session logs in again at level 1.
      setAsking(null)
      setPrompt('=>')
    } finally {
      setBusy(false)
      input.current?.focus()
    }
  }

  return (
    <div className="rtacp-sheet relayp-command">
      <div className="relayp-transcript mono">
        {log.map((entry, i) => (
          <div key={i}>
            {entry.typed && <div className="relayp-typed">{entry.typed}</div>}
            {entry.text && <pre className={entry.failed ? 'relayp-out bad' : 'relayp-out'}>{entry.text}</pre>}
          </div>
        ))}
        <div ref={end} />
      </div>
      <div className="rtacp-bar">
        <span className="mono relayp-prompt">{asking ? '?' : prompt}</span>
        <TextInput ref={input} className="ui-input mono rtacp-search" value={line} spellCheck={false} autoFocus
          type={asking === 'password' ? 'password' : 'text'} autoComplete="off"
          onChange={(e) => setLine(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') send()
            if (asking) return
            if (e.key === 'ArrowUp' && history.length) {
              e.preventDefault()
              const next = Math.min(back + 1, history.length - 1)
              setBack(next)
              setLine(history[next])
            }
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              const next = back - 1
              setBack(Math.max(-1, next))
              setLine(next < 0 ? '' : history[next])
            }
          }} />
        <Button disabled={busy || (!line.trim() && !asking)} onClick={send}>{busy ? <Spinner /> : 'Send'}</Button>
      </div>
    </div>
  )
}
