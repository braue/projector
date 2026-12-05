// The Test pane — the bench as it stands, in tabs. "Devices" is every bench
// device as a card: RTACs (Eth_02 and running project, read over the web)
// and relays (ID, read over Telnet), filtered by kind. Clicking a card opens
// its panel over the pane (RtacPanel / RelayPanel). Right-clicking an RTAC —
// or one of several Ctrl+clicked — offers a firmware upgrade for it, or for
// all of them in turn.
//
// After it, one tab per switch (all SEL-2730M): its faceplate over one lane
// per VLAN, holding the devices plugged into it. Dragging a card onto
// another lane moves its switch port to that VLAN, at once; Ctrl+click picks
// several to drag together. A lane's name renames its VLAN, its ✕ deletes it
// (the switch puts its ports back on VLAN 1), and "+ VLAN" adds one. "+"
// beside the tabs adds a switch; right-clicking a switch's tab renames or
// removes it.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  editTestVlan,
  fetchBenchDevices,
  fetchSwitches,
  fetchTestNetwork,
  moveTestDevices,
  openRemoteDesktop,
  readRtacIntoAcrtac,
  rebootRtacs,
  saveBenchDevices,
  saveSwitches,
  scanTestNetwork,
  writeAcrtacConnections,
  type BenchDevice,
  type TestDeviceState,
  type TestScan,
  type TestSwitch,
  type TestSwitchState,
} from '../api'
import { benchFromCsv, benchToCsv } from '../lib/benchCsv'
import { errorMessage } from '../lib/errors'
import { onEvent } from '../lib/events'
import { formatStamp } from '../lib/format'
import { useJobs } from '../lib/jobs'
import { saveSettings, setting } from '../lib/settings'
import { useAction } from '../lib/useAction'
import { RelayPanel } from './RelayPanel'
import { AcrtacUploadModal } from './AcrtacUploadModal'
import { acrtacStep, FirmwareModal, firmwareStep, RtacPanel } from './RtacPanel'
import type { ToolJob } from '../types'
import { Button, ContextMenu, Modal, RowAction, Spinner, TextInput } from './ui'

const DEFAULT_VLAN = 1
// One hue per VLAN, in VID order — the tree's category hues; VLAN 1 is grey.
const HUES = ['blue', 'green', 'amber', 'violet', 'pink', 'cyan'].map((h) => `var(--hue-${h})`)
const KIND_LABEL: Record<BenchDevice['kind'], string> = { rtac: 'RTAC', relay: 'Relay', pc: 'PC', other: 'Other' }
const KIND_ORDER: Record<BenchDevice['kind'], number> = { rtac: 0, relay: 1, pc: 2, other: 3 }

type Filter = 'all' | BenchDevice['kind']

// The port an RTAC card shows under its network IP ('' for none; the
// backend reads the same settings key to know which port a scan reads).
const CARD_KEY = 'testNetworkCardPort'
const CARD_CHOICES = [
  { value: '', label: 'None' },
  ...['Eth_01', 'Eth_02', 'Eth_03', 'Eth_04', 'Eth_05', 'Eth_06', 'Eth_F'].map((p) => ({ value: p, label: p })),
]
const cardPort = () => setting<string>(CARD_KEY, '')

/** A FID's release, for a card: "SEL-3555-R154-V2-Z009003-D20250410" → "R154". */
/** "SEL-3555-R154-…" → "3555", "SEL-651R-2-R411-…" → "651R". */
function modelOf(fid: string | null | undefined): string | null {
  return /^SEL-([0-9A-Z]+)/i.exec(fid ?? '')?.[1]?.toUpperCase() ?? null
}

function releaseOf(fid: string | null | undefined): string | null {
  return /-(R\d+)(?=-|$)/.exec(fid ?? '')?.[1] ?? null
}

interface Lane {
  vid: number
  name: string
  color: string
  /** Bench devices whose port is untagged here. */
  devices: BenchDevice[]
  /** Bench devices whose port carries this VLAN tagged (a trunk, the Pi). */
  trunks: BenchDevice[]
  /** Member ports nobody in the bench table sits on. */
  empty: number[]
}

/** One switch with moves still on their way to it already applied, so a
 *  dropped card stays where it was dropped while the switch catches up. */
function withMoves(sw: TestSwitchState, bench: BenchDevice[], moving: Map<string, number>): TestSwitchState {
  if (!moving.size) return sw
  const ports = new Map([...moving].flatMap(([id, vid]) => {
    const d = bench.find((b) => b.id === id)
    return d ? [[Number(d.port), vid] as const] : []
  }))
  const vlans = sw.vlans.map((v) => ({
    ...v,
    untagged: [...v.untagged.filter((p) => !ports.has(p)),
      ...[...ports].filter(([, vid]) => vid === v.vid).map(([p]) => p)].sort((a, b) => a - b),
  }))
  return { ...sw, vlans }
}

function buildLanes(sw: TestSwitchState, bench: BenchDevice[]): Lane[] {
  const byPort = new Map(bench.map((d) => [Number(d.port), d]))
  let hue = 0
  const lanes = sw.vlans.map((v): Lane => ({
    vid: v.vid,
    name: v.name,
    color: v.vid === DEFAULT_VLAN ? 'var(--ghost)' : HUES[hue++ % HUES.length],
    devices: v.untagged.flatMap((p) => byPort.get(p) ?? []),
    trunks: v.tagged.flatMap((p) => byPort.get(p) ?? []),
    empty: v.untagged.filter((p) => !byPort.has(p)),
  }))
  // Test VLANs first, the default VLAN (where idle ports park) last.
  return [...lanes.filter((l) => l.vid !== DEFAULT_VLAN), ...lanes.filter((l) => l.vid === DEFAULT_VLAN)]
}

export function TestNetworkView({ active }: { active: boolean }) {
  const [scan, setScan] = useState<TestScan | null>(null)
  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 'devices', or a switch's IP.
  const [tab, setTab] = useState<string>('devices')
  const [switchList, setSwitchList] = useState<TestSwitch[]>([])
  const [switchEdit, setSwitchEdit] = useState<{ at: number | null } | null>(null)
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; at: number } | null>(null)
  const [open, setOpen] = useState<BenchDevice | null>(null)
  const [benchOpen, setBenchOpen] = useState(false)
  // Save to AcRTAC: the saved bench table into AcRTAC's SEL3530.csv.
  const [connections, setConnections] = useState<{ text: string; title?: string; failed?: boolean } | null>(null)
  const [writingConnections, setWritingConnections] = useState(false)
  // Ctrl+click selection (cleared on a tab change), the card menu, and the
  // firmware window it opens for one or more RTACs.
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [menu, setMenu] = useState<{ x: number; y: number; devices: string[] } | null>(null)
  const [firmware, setFirmware] = useState<string[] | null>(null)
  const [rebooting, setRebooting] = useState<string[] | null>(null)
  const [uploading, setUploading] = useState<string[] | null>(null)
  const [menuError, setMenuError] = useState<string | null>(null)
  const jobs = useJobs()

  const saveToAcrtac = async () => {
    setWritingConnections(true)
    setConnections(null)
    try {
      const r = await writeAcrtacConnections()
      const text = `SEL3530.csv: ${r.added.length} added, ${r.updated.length} updated`
      setConnections({ text, title: `${text}\n${r.file}` })
    } catch (err) {
      setConnections({ text: errorMessage(err), failed: true })
    } finally {
      setWritingConnections(false)
    }
  }

  const refresh = useCallback(async () => {
    setScanning(true)
    setError(null)
    try {
      setScan(await scanTestNetwork())
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setScanning(false)
    }
  }, [])

  // First open reads what the backend last saw, scanning if it saw nothing;
  // a scan from anywhere (an upload landing) is announced and re-read.
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    if (!active || loaded) return
    setLoaded(true)
    fetchSwitches().then(setSwitchList, () => {})
    fetchTestNetwork().then(
      (state) => (state.scan ? setScan(state.scan) : void refresh()),
      (err) => setError(errorMessage(err)),
    )
  }, [active, loaded, refresh])
  useEffect(() => onEvent('test-network', () => {
    fetchTestNetwork().then((state) => state.scan && setScan(state.scan), () => {})
    fetchSwitches().then(setSwitchList, () => {})
  }), [])

  // The tabs come from the saved list; a scan's switch has the VLANs.
  const switches = switchList.length ? switchList : (scan?.switches ?? []).map(({ name, ip }) => ({ name, ip }))
  useEffect(() => {
    if (tab !== 'devices' && switches.length && !switches.some((s) => s.ip === tab)) setTab('devices')
  }, [tab, switches])
  useEffect(() => {
    setSelected(new Set())
  }, [tab])

  const states = useMemo(() => new Map((scan?.devices ?? []).map((d) => [d.id, d])), [scan])
  // What each device is doing right now (a job about it), as its card says it.
  const activity = useMemo(() => {
    const now = new Map<string, string>()
    for (const j of jobs) {
      for (const d of (j.meta?.devices as string[] | undefined) ?? []) {
        const step = firmwareStep(j, d) ?? rebootStep(j, d) ?? acrtacStep(j, d)
        if (step) now.set(d, step)
      }
      if (j.status !== 'running' || typeof j.meta?.device !== 'string') continue
      const type = j.meta.type
      const label = type === 'test-command' ? `${String(j.meta.command)} ${String(j.meta.project)}`
        : type === 'relay-event' ? `← Event ${String(j.meta.event)}`
        : null
      if (label) now.set(j.meta.device, label)
    }
    return now
  }, [jobs])

  // Esc lets go of the selection.
  useEffect(() => {
    if (!active || !selected.size || open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelected(new Set())
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, selected, open])

  const toggle = (id: string) => setSelected((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const cardClick = (d: BenchDevice, e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey) return toggle(d.id)
    setSelected(new Set())
    if (d.kind === 'pc') {
      setMenuError(null)
      openRemoteDesktop(d.id).catch((err) => setMenuError(errorMessage(err)))
    } else if (d.kind !== 'other') setOpen(d)
  }
  /** The card menu: RTACs only, the whole selection when the card is in it. */
  const cardMenu = (d: BenchDevice, e: React.MouseEvent, shown: BenchDevice[]) => {
    if (d.kind !== 'rtac') return
    e.preventDefault()
    const group = selected.has(d.id) && selected.size > 1
      ? shown.filter((x) => selected.has(x.id) && x.kind === 'rtac').map((x) => x.id)
      : [d.id]
    setMenu({ x: e.clientX, y: e.clientY, devices: group })
  }

  const putSwitches = async (next: TestSwitch[], moved: Record<string, string> = {}) => {
    setSwitchList(await saveSwitches(next, moved))
    refresh()
  }
  const removeSwitch = async (at: number) => {
    const sw = switches[at]
    if (!window.confirm(`Remove ${sw.name}? Its devices stay on the bench, on no switch.`)) return
    try {
      await putSwitches(switches.filter((_, i) => i !== at))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  const current = tab === 'devices' ? null : scan?.switches.find((s) => s.ip === tab) ?? null
  const bench = scan?.bench ?? []

  return (
    <main className="preview testnet">
      <header className="preview-header testnet-head">
        <div className="preview-title-row">
          <h2>Test network</h2>
          <span className="testnet-spacer" />
          {scan && <span className="dim testnet-at">{formatStamp(Date.parse(scan.at))}</span>}
          {connections && (
            <span className={connections.failed ? 'tool-error testnet-wrote' : 'dim testnet-wrote'} title={connections.title}>
              {connections.text}
            </span>
          )}
          <Button onClick={() => setBenchOpen(true)}>Bench…</Button>
          <Button disabled={writingConnections} onClick={saveToAcrtac}>
            {writingConnections ? <Spinner /> : 'Save to AcRTAC'}
          </Button>
          <Button disabled={scanning} onClick={() => refresh()}>
            {scanning ? <Spinner /> : 'Refresh'}
          </Button>
        </div>
        <nav className="testnet-tabs">
          <button className={tab === 'devices' ? 'testnet-tab on' : 'testnet-tab'} onClick={() => setTab('devices')}>
            Devices
          </button>
          <span className="testnet-tabs-rule" />
          {switches.map((sw, i) => {
            const read = scan?.switches.find((s) => s.ip === sw.ip)
            return (
              <button key={sw.ip} className={tab === sw.ip ? 'testnet-tab on' : 'testnet-tab'} title={sw.ip}
                onClick={() => setTab(sw.ip)}
                onContextMenu={(e) => {
                  e.preventDefault()
                  setTabMenu({ x: e.clientX, y: e.clientY, at: i })
                }}>
                {read?.error && <span className="testnet-dot bad" />}
                {sw.name}
              </button>
            )
          })}
          <button className="testnet-tab add" title="Add a switch" onClick={() => setSwitchEdit({ at: null })}>+</button>
        </nav>
      </header>

      <div className="testnet-body">
        {error && <div className="tool-error">{error}</div>}
        {menuError && <div className="tool-error">{menuError}</div>}
        {!scan && !error && <div className="pane-message">{scanning ? 'Reading…' : ''}</div>}

        {scan && tab === 'devices' && (
          <DevicesView bench={bench} states={states} activity={activity} selected={selected}
            onClick={cardClick} onMenu={cardMenu} />
        )}
        {scan && current && (
          <SwitchView key={current.ip} sw={current}
            bench={bench.filter((d) => d.switch === current.ip)}
            states={states} activity={activity} selected={selected} setSelected={setSelected}
            setScan={setScan} onRescan={refresh}
            onClick={cardClick} onMenu={cardMenu} />
        )}
        {scan && tab !== 'devices' && !current && (
          <div className="pane-message">{scanning ? 'Reading…' : 'Not read yet.'}</div>
        )}
      </div>

      {open && open.kind === 'rtac' && (
        <RtacPanel key={open.id} device={open} state={states.get(open.id)}
          onClose={() => setOpen(null)}
          onScan={setScan} />
      )}
      {open && open.kind === 'relay' && (
        <RelayPanel key={open.id} device={open} state={states.get(open.id)} onClose={() => setOpen(null)} />
      )}

      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
          {
            label: menu.devices.length > 1 ? `Upload · ${menu.devices.length} RTACs` : 'Upload',
            onClick: () => setUploading(menu.devices),
          },
          {
            label: menu.devices.length > 1 ? `Read · ${menu.devices.length} RTACs` : 'Read',
            onClick: () => {
              setMenuError(null)
              readRtacIntoAcrtac({ devices: menu.devices }).catch((err) => setMenuError(errorMessage(err)))
            },
          },
          {
            label: menu.devices.length > 1 ? `Firmware upgrade · ${menu.devices.length} RTACs` : 'Firmware upgrade',
            onClick: () => setFirmware(menu.devices),
          },
          {
            label: menu.devices.length > 1 ? `Reboot · ${menu.devices.length} RTACs` : 'Reboot',
            danger: true,
            onClick: () => setRebooting(menu.devices),
          },
        ]} />
      )}
      {firmware && <FirmwareModal devices={firmware} onClose={() => setFirmware(null)} />}
      {rebooting && <RebootModal devices={rebooting} onClose={() => setRebooting(null)} />}
      {uploading && (
        <AcrtacUploadModal devices={uploading}
          running={new Map(uploading.map((id) => [id, states.get(id)?.project?.name ?? null]))}
          onClose={() => setUploading(null)} />
      )}

      {tabMenu && (
        <ContextMenu x={tabMenu.x} y={tabMenu.y} onClose={() => setTabMenu(null)} items={[
          { label: 'Edit…', onClick: () => setSwitchEdit({ at: tabMenu.at }) },
          { label: 'Remove', danger: true, onClick: () => removeSwitch(tabMenu.at) },
        ]} />
      )}
      {switchEdit && (
        <SwitchModal initial={switchEdit.at === null ? null : switches[switchEdit.at]}
          taken={switches.filter((_, i) => i !== switchEdit.at)}
          onClose={() => setSwitchEdit(null)}
          onSave={async (sw) => {
            const next = switchEdit.at === null
              ? [...switches, sw]
              : switches.map((s, i) => (i === switchEdit.at ? sw : s))
            const old = switchEdit.at === null ? null : switches[switchEdit.at]
            await putSwitches(next, old && old.ip !== sw.ip ? { [old.ip]: sw.ip } : {})
            setSwitchEdit(null)
            if (switchEdit.at === null || tab === switches[switchEdit.at]?.ip) setTab(sw.ip)
          }} />
      )}

      {benchOpen && (
        <BenchModal switches={switches}
          onClose={() => setBenchOpen(false)}
          onSaved={() => {
            setBenchOpen(false)
            refresh()
          }} />
      )}
    </main>
  )
}

// --- the Devices tab ---------------------------------------------------------------

function DevicesView({
  bench,
  states,
  activity,
  selected,
  onClick,
  onMenu,
}: {
  bench: BenchDevice[]
  states: Map<string, TestDeviceState>
  activity: Map<string, string>
  selected: Set<string>
  onClick: (d: BenchDevice, e: React.MouseEvent) => void
  onMenu: (d: BenchDevice, e: React.MouseEvent, shown: BenchDevice[]) => void
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: bench.length }
    for (const d of bench) c[d.kind] = (c[d.kind] ?? 0) + 1
    return c
  }, [bench])
  const shown = useMemo(() => bench
    .filter((d) => filter === 'all' || d.kind === filter)
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id.localeCompare(b.id, undefined, { numeric: true })),
  [bench, filter])
  const filters: [Filter, string][] = [['all', 'All'], ['rtac', 'RTACs'], ['relay', 'Relays'], ['pc', 'PCs'], ['other', 'Other']]

  return (
    <div className="testnet-devices">
      <div className="testnet-filters">
        {filters.map(([key, label]) => (
          <button key={key} className={filter === key ? 'testnet-chip on' : 'testnet-chip'} onClick={() => setFilter(key)}>
            {label}
            <span className="testnet-chip-n">{counts[key] ?? 0}</span>
          </button>
        ))}
      </div>
      <div className="testnet-cards grid">
        {shown.map((d) => (
          <DeviceCard key={d.id} device={d} state={states.get(d.id)} activity={activity.get(d.id)}
            selected={selected.has(d.id)} showKind
            onClick={(e) => onClick(d, e)}
            onContextMenu={(e) => onMenu(d, e, shown)} />
        ))}
        {!shown.length && <div className="testnet-empty dim">None.</div>}
      </div>
    </div>
  )
}

// --- a switch tab ------------------------------------------------------------------

function SwitchView({
  sw,
  bench,
  states,
  activity,
  selected,
  setSelected,
  setScan,
  onRescan,
  onClick,
  onMenu,
}: {
  sw: TestSwitchState
  /** The bench devices plugged into this switch. */
  bench: BenchDevice[]
  states: Map<string, TestDeviceState>
  activity: Map<string, string>
  selected: Set<string>
  setSelected: (next: Set<string>) => void
  setScan: (scan: TestScan) => void
  onRescan: () => void
  onClick: (d: BenchDevice, e: React.MouseEvent) => void
  onMenu: (d: BenchDevice, e: React.MouseEvent, shown: BenchDevice[]) => void
}) {
  const [error, setError] = useState<string | null>(null)
  const [hoverPort, setHoverPort] = useState<number | null>(null)
  // Drag and drop: the cards in hand, the lane under them, and drops the
  // switch hasn't confirmed yet (device id → VLAN).
  const [dragging, setDragging] = useState<BenchDevice[] | null>(null)
  const [dropVid, setDropVid] = useState<number | null>(null)
  const [moving, setMoving] = useState<Map<string, number>>(new Map())
  // VLAN edits: the lane whose name is being typed, the add window, and the
  // VLANs a delete is on its way to the switch for.
  const [renaming, setRenaming] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  const [deleting, setDeleting] = useState<Set<number>>(new Set())

  const shown = useMemo(() => withMoves(sw, bench, moving), [sw, bench, moving])
  const lanes = useMemo(() => buildLanes(shown, bench), [shown, bench])
  const portColor = useMemo(() => {
    const colors = new Map<number, string>()
    for (const lane of lanes) {
      for (const v of shown.vlans) {
        if (v.vid === lane.vid) v.untagged.forEach((p) => colors.set(p, lane.color))
      }
    }
    return colors
  }, [lanes, shown])

  const move = async (devices: BenchDevice[], vid: number) => {
    const ids = devices.map((d) => d.id)
    setMoving((current) => {
      const next = new Map(current)
      for (const id of ids) next.set(id, vid)
      return next
    })
    setError(null)
    try {
      setScan((await moveTestDevices({ switchIp: sw.ip, devices: ids, vid })).scan)
    } catch (err) {
      setError(`${ids.join(', ')} → VLAN ${vid}: ${errorMessage(err)}`)
    } finally {
      setMoving((current) => {
        const next = new Map(current)
        for (const id of ids) next.delete(id)
        return next
      })
    }
  }

  /** One VLAN edit on the switch; the page takes the VLAN table it re-read
   *  (or rescans when the backend has no snapshot to patch). Throws. */
  const editVlan = async (args: { op: 'add' | 'rename' | 'delete'; vid: number; name?: string }) => {
    setError(null)
    const { scan: next } = await editTestVlan({ switchIp: sw.ip, ...args })
    if (next) setScan(next)
    else onRescan()
  }

  const rename = async (vid: number, name: string) => {
    try {
      await editVlan({ op: 'rename', vid, name })
    } catch (err) {
      setError(`VLAN ${vid}: ${errorMessage(err)}`)
    } finally {
      setRenaming(null)
    }
  }

  const remove = async (lane: Lane) => {
    const what = `VLAN ${lane.vid}${lane.name ? ` "${lane.name}"` : ''}`
    if (!window.confirm(lane.devices.length || lane.empty.length
      ? `Delete ${what}? Its ports go to VLAN ${DEFAULT_VLAN}.`
      : `Delete ${what}?`)) return
    setDeleting((current) => new Set(current).add(lane.vid))
    try {
      await editVlan({ op: 'delete', vid: lane.vid })
    } catch (err) {
      setError(`${what}: ${errorMessage(err)}`)
    } finally {
      setDeleting((current) => {
        const next = new Set(current)
        next.delete(lane.vid)
        return next
      })
    }
  }

  // The cards a drag from `device` carries: the whole selection when the
  // card is in it, else just that card.
  const dragSet = (device: BenchDevice): BenchDevice[] => {
    if (!selected.has(device.id) || selected.size < 2) return [device]
    return lanes.flatMap((lane) => lane.devices).filter((d) => selected.has(d.id) && !moving.has(d.id))
  }
  const onLanes = lanes.flatMap((l) => l.devices)

  if (sw.error) return <div className="tool-error">{sw.name}: {sw.error}</div>

  return (
    <>
      <div className="testnet-switchbar">
        <span className="mono dim">{sw.ip}</span>
        <span className="testnet-spacer" />
        <Button onClick={() => setAdding(true)}>+ VLAN</Button>
      </div>
      {error && <div className="tool-error">{error}</div>}
      <Faceplate sw={shown} bench={bench} portColor={portColor} hoverPort={hoverPort} onHover={setHoverPort} />
      <div className="testnet-lanes">
        {lanes.map((lane) => (
          <section key={lane.vid}
            className={'testnet-lane' + (lane.vid === DEFAULT_VLAN ? ' idle' : '')
              + (dropVid === lane.vid ? ' drop' : '') + (deleting.has(lane.vid) ? ' deleting' : '')}
            style={{ '--lane': lane.color } as React.CSSProperties}
            onDragOver={(e) => {
              const arriving = (dragging ?? []).filter((d) => !lane.devices.some((x) => x.id === d.id))
              if (!arriving.length) return
              e.preventDefault()
              setDropVid(lane.vid)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropVid(null)
            }}
            onDrop={(e) => {
              e.preventDefault()
              setDropVid(null)
              const arriving = (dragging ?? []).filter((d) => !lane.devices.some((x) => x.id === d.id))
              if (!arriving.length) return
              setSelected(new Set())
              move(arriving, lane.vid)
            }}>
            <header className="testnet-lane-head">
              <span className="testnet-vid">VLAN {lane.vid}</span>
              {renaming === lane.vid ? (
                <LaneNameInput initial={lane.name}
                  onCommit={(name) => rename(lane.vid, name)}
                  onCancel={() => setRenaming(null)} />
              ) : (
                <button className="testnet-lane-name" title="Rename"
                  disabled={deleting.has(lane.vid)}
                  onClick={() => setRenaming(lane.vid)}>
                  {lane.name || '—'}
                </button>
              )}
              {lane.vid !== DEFAULT_VLAN && !deleting.has(lane.vid) && (
                <RowAction kind="delete" title="Delete" onClick={() => remove(lane)} />
              )}
              {deleting.has(lane.vid) && <Spinner />}
            </header>
            <div className="testnet-cards">
              {lane.devices.map((d) => (
                <DeviceCard key={d.id} device={d} state={states.get(d.id)}
                  activity={activity.get(d.id)}
                  moving={moving.has(d.id)}
                  selected={selected.has(d.id)}
                  drag={{
                    start: () => {
                      const set = dragSet(d)
                      if (set.length === 1) setSelected(new Set())
                      setDragging(set)
                      return set.length
                    },
                    end: () => setDragging(null),
                  }}
                  hover={hoverPort === Number(d.port)}
                  onHover={(on) => setHoverPort(on ? Number(d.port) : null)}
                  onContextMenu={(e) => onMenu(d, e, onLanes)}
                  onClick={(e) => onClick(d, e)} />
              ))}
              {lane.trunks.map((d) => (
                <div key={`t-${d.id}`} className={hoverPort === Number(d.port) ? 'testnet-trunk hover' : 'testnet-trunk'}
                  onMouseEnter={() => setHoverPort(Number(d.port))}
                  onMouseLeave={() => setHoverPort(null)}>
                  <span className="testnet-trunk-name">{d.id}</span>
                  <span className="dim">port {d.port} · tagged</span>
                </div>
              ))}
              {lane.empty.length > 0 && (
                <div className="testnet-empty dim">
                  {lane.vid === DEFAULT_VLAN
                    ? `${lane.empty.length} empty ports`
                    : `port ${lane.empty.join(', ')}`}
                </div>
              )}
              {!lane.devices.length && !lane.trunks.length && !lane.empty.length && (
                <div className="testnet-empty dim">None.</div>
              )}
            </div>
          </section>
        ))}
      </div>

      {adding && (
        <AddVlanModal taken={sw.vlans.map((v) => v.vid)}
          onClose={() => setAdding(false)}
          onAdd={async (vid, name) => {
            await editVlan({ op: 'add', vid, name })
            setAdding(false)
          }} />
      )}
    </>
  )
}

/** What a reboot job says on one RTAC's card while it runs. */
function rebootStep(job: ToolJob, device: string): string | null {
  const meta = job.meta ?? {}
  if (meta.type !== 'test-reboot' || job.status !== 'running') return null
  if (!(meta.devices as string[] | undefined)?.includes(device)) return null
  if ((meta.done as string[] | undefined)?.includes(device)) return 'Rebooted ✓'
  if ((meta.failed as string[] | undefined)?.includes(device)) return 'Reboot ✗'
  if ((meta.down as string[] | undefined)?.includes(device)) return 'Restarting…'
  return 'Rebooting…'
}

/** Confirm a reboot of one or several RTACs. */
function RebootModal({ devices, onClose }: { devices: string[]; onClose: () => void }) {
  const { run, busy, error } = useAction()
  const go = () => run(async () => {
    await rebootRtacs(devices)
    onClose()
  })
  return (
    <Modal title={devices.length > 1 ? `Reboot ${devices.length} RTACs` : `Reboot ${devices[0]}`} onClose={onClose} locked={busy}>
      <div className="testnet-addvlan">
        {devices.length > 1 && <div className="testnet-reboot-list mono">{devices.join(', ')}</div>}
        {error && <div className="modal-error">{error}</div>}
        <div className="testnet-upload-bar">
          <Button variant="primary" disabled={busy} onClick={go}>{busy ? <Spinner /> : 'Reboot'}</Button>
        </div>
      </div>
    </Modal>
  )
}

/** Add a switch, or change one's name / IP. */
function SwitchModal({
  initial,
  taken,
  onClose,
  onSave,
}: {
  initial: TestSwitch | null
  taken: TestSwitch[]
  onClose: () => void
  onSave: (sw: TestSwitch) => Promise<void>
}) {
  const [name, setName] = useState(initial?.name ?? '')
  const [ip, setIp] = useState(initial?.ip ?? '')
  const [user, setUser] = useState(initial?.user ?? '')
  const [password, setPassword] = useState(initial?.password ?? '')
  const { run, busy, error } = useAction()
  const clash = taken.some((s) => s.ip === ip.trim())
  const valid = ip.trim() !== '' && !clash
  const save = () => valid && !busy && run(() => onSave({
    name: name.trim() || ip.trim(),
    ip: ip.trim(),
    ...(user.trim() ? { user: user.trim() } : {}),
    ...(password.trim() ? { password: password.trim() } : {}),
  }))
  const enter = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') save()
  }
  return (
    <Modal title={initial ? `Switch · ${initial.name}` : 'New switch'} onClose={onClose} locked={busy}>
      <div className="testnet-addvlan">
        <TextInput label="Name" value={name} autoFocus maxLength={64} disabled={busy}
          onChange={(e) => setName(e.target.value)} onKeyDown={enter} />
        <TextInput label="IP" value={ip} disabled={busy} spellCheck={false}
          onChange={(e) => setIp(e.target.value)} onKeyDown={enter} />
        <TextInput label="User" value={user} placeholder="SEL" disabled={busy} spellCheck={false}
          onChange={(e) => setUser(e.target.value)} onKeyDown={enter} />
        <TextInput label="Password" value={password} placeholder="SEL" disabled={busy} spellCheck={false}
          onChange={(e) => setPassword(e.target.value)} onKeyDown={enter} />
        {clash && <div className="modal-error">A switch has that IP.</div>}
        {error && <div className="modal-error">{error}</div>}
        <div className="testnet-upload-bar">
          <Button variant="primary" disabled={!valid || busy} onClick={save}>{busy ? <Spinner /> : 'Save'}</Button>
        </div>
      </div>
    </Modal>
  )
}

/** A lane's name, being typed: Enter or clicking away saves a changed name,
 *  Esc (or an unchanged / emptied one) leaves it. */
function LaneNameInput({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string
  onCommit: (name: string) => Promise<void>
  onCancel: () => void
}) {
  const [value, setValue] = useState(initial)
  const [pending, setPending] = useState(false)
  // Set once Esc or a commit has finished the field, so the blur that
  // follows can't act a second time.
  const done = useRef(false)
  const finish = () => {
    if (done.current) return
    done.current = true
    const name = value.trim()
    if (!name || name === initial) return onCancel()
    setPending(true)
    onCommit(name)
  }
  return (
    <span className="testnet-lane-rename">
      <TextInput autoFocus value={value} maxLength={128} spellCheck={false} disabled={pending}
        onChange={(e) => setValue(e.target.value)}
        onBlur={finish}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') {
            done.current = true
            onCancel()
          }
        }} />
      {pending && <Spinner />}
    </span>
  )
}

/** A new VLAN: its ID (the next free one above the highest, to start) and
 *  name. It starts with no ports — drag cards onto it. */
function AddVlanModal({
  taken,
  onClose,
  onAdd,
}: {
  taken: number[]
  onClose: () => void
  onAdd: (vid: number, name: string) => Promise<void>
}) {
  const [vid, setVid] = useState(() => String(Math.min(4094, Math.max(1, ...taken) + 1)))
  const [name, setName] = useState('')
  const { run, busy, error } = useAction()
  const n = Number(vid.trim())
  const valid = Number.isInteger(n) && n >= 1 && n <= 4094 && !taken.includes(n) && name.trim() !== ''
  const add = () => valid && !busy && run(() => onAdd(n, name.trim()))
  const enter = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') add()
  }
  return (
    <Modal title="New VLAN" onClose={onClose} locked={busy}>
      <div className="testnet-addvlan">
        <TextInput label="VLAN" value={vid} disabled={busy} className="ui-input testnet-addvlan-vid"
          onChange={(e) => setVid(e.target.value)} onKeyDown={enter} />
        <TextInput label="Name" value={name} autoFocus maxLength={128} disabled={busy}
          onChange={(e) => setName(e.target.value)} onKeyDown={enter} />
        {taken.includes(n) && <div className="modal-error">VLAN {n} exists.</div>}
        {error && <div className="modal-error">{error}</div>}
        <div className="testnet-upload-bar">
          <Button variant="primary" disabled={!valid || busy} onClick={add}>{busy ? <Spinner /> : 'Add'}</Button>
        </div>
      </div>
    </Modal>
  )
}

/** The switch's front: odd ports on top, even below, each tinted by its
 *  untagged VLAN; a tagged port also gets a ring. */
function Faceplate({
  sw,
  bench,
  portColor,
  hoverPort,
  onHover,
}: {
  sw: TestSwitchState
  bench: BenchDevice[]
  portColor: Map<number, string>
  hoverPort: number | null
  onHover: (port: number | null) => void
}) {
  const byPort = new Map(bench.map((d) => [Number(d.port), d]))
  const tagged = new Set(sw.vlans.flatMap((v) => v.tagged))
  const ports = sw.ports
  const rows = [ports.filter((p) => p % 2 === 1), ports.filter((p) => p % 2 === 0)]
  return (
    <div className="testnet-faceplate">
      {rows.map((row, i) => (
        <div key={i} className="testnet-portrow">
          {row.map((p) => {
            const device = byPort.get(p)
            return (
              <div key={p}
                className={'testnet-port' + (device ? ' used' : '') + (tagged.has(p) ? ' tagged' : '')
                  + (hoverPort === p ? ' hover' : '')}
                style={{ '--port': portColor.get(p) ?? 'var(--border)' } as React.CSSProperties}
                title={device ? `${device.id} · port ${p}` : `port ${p}`}
                onMouseEnter={() => onHover(p)}
                onMouseLeave={() => onHover(null)}>
                <span className="testnet-port-n">{p}</span>
                {device && <span className="testnet-port-dev">{device.id}</span>}
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

/** The grey line on an RTAC card: the chosen port's address, if one is chosen. */
function CardAddress({ state, port }: { state: TestDeviceState | undefined; port: string }) {
  if (!port) return <span> </span>
  const a = state?.addresses?.[port]
  return (
    <span title={a?.ip ? `${port} ${a.ip}${a.gateway ? ` via ${a.gateway}` : ''}` : port}>
      {a?.ip?.split('/')[0] ?? '—'}
    </span>
  )
}

function DeviceCard({
  device,
  state,
  activity,
  moving = false,
  selected,
  drag,
  showKind = false,
  hover = false,
  onHover,
  onClick,
  onContextMenu,
}: {
  device: BenchDevice
  state: TestDeviceState | undefined
  /** A job in flight on it, as the card says it: "→ Project", "← Reading", "Restarting…". */
  activity: string | undefined
  moving?: boolean
  selected: boolean
  /** On a switch tab: `start` returns how many cards the drag carries. */
  drag?: { start: () => number; end: () => void }
  /** On the Devices tab: the kind and switch port, not just the port. */
  showKind?: boolean
  hover?: boolean
  onHover?: (on: boolean) => void
  onClick: (e: React.MouseEvent) => void
  onContextMenu: (e: React.MouseEvent) => void
}) {
  const rtac = device.kind === 'rtac'
  const relay = device.kind === 'relay'
  const pc = device.kind === 'pc'
  const release = releaseOf(state?.fid)
  const port = cardPort()
  const status = device.kind === 'other' ? null
    : activity || moving ? 'busy'
    : state?.error ? 'bad'
    : relay ? (state?.model ? 'ok' : 'warn')
    : pc ? (state ? 'ok' : 'warn')
    : state?.project?.state === 'running' ? 'ok' : 'warn'
  return (
    <div
      className={'testnet-card' + (device.kind !== 'other' ? ' rtac' : '') + (hover ? ' hover' : '')
        + (moving ? ' moving' : '') + (selected ? ' selected' : '')}
      draggable={!!drag && !moving}
      onDragStart={drag && ((e) => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', device.id)
        const count = drag.start()
        if (count > 1) {
          // One ghost for the group: "5 devices".
          const ghost = document.createElement('div')
          ghost.className = 'testnet-ghost'
          ghost.textContent = `${count} devices`
          document.body.appendChild(ghost)
          e.dataTransfer.setDragImage(ghost, 12, 12)
          setTimeout(() => ghost.remove(), 0)
        }
      })}
      onDragEnd={drag?.end}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onMouseEnter={onHover && (() => onHover(true))}
      onMouseLeave={onHover && (() => onHover(false))}
      title={state?.error ?? (pc ? 'Open Remote Desktop' : undefined)}>
      <div className="testnet-card-top">
        <span className="testnet-card-name">{device.id}</span>
        {showKind ? (
          <span className="dim" title={KIND_LABEL[device.kind]}>
            {(device.kind !== 'other' && modelOf(state?.fid)) || KIND_LABEL[device.kind]}
          </span>
        ) : <span className="dim">port {device.port}</span>}
      </div>
      <div className="testnet-card-ip mono">
        <span title="Network IP">{device.networkIp || ' '}</span>
        {release && <span className="testnet-card-fw" title={state?.fid ?? undefined}>{release}</span>}
      </div>
      <div className="testnet-card-net mono dim">
        {rtac ? <CardAddress state={state} port={port} /> : ' '}
      </div>
      {status && (
        <div className="testnet-card-proj">
          <span className={`testnet-dot ${status}`} />
          {activity ? (
            <span className="testnet-proj-name">{activity}</span>
          ) : state?.error ? (
            <span className="testnet-proj-name bad">Unreachable</span>
          ) : pc ? (
            <span className="testnet-proj-name" title={device.user ? `Remote Desktop as ${device.user}` : undefined}>
              {state ? device.user || 'Remote Desktop' : 'Not read'}
            </span>
          ) : relay ? (
            <span className="testnet-proj-name" title={state?.fid ?? undefined}>{state?.deviceId ?? (state ? 'Online' : 'Not read')}</span>
          ) : state?.project ? (
            <span className="testnet-proj-name" title={state.project.state}>{state.project.name}</span>
          ) : (
            <span className="testnet-proj-name dim">No project</span>
          )}
        </div>
      )}
    </div>
  )
}

// --- the bench device table ---------------------------------------------------

type DraftDevice = Omit<BenchDevice, 'telnetPort'> & { telnetPort: string; key: number }

const blank = (key: number, sw: string): DraftDevice =>
  ({ id: '', kind: 'rtac', networkIp: '', port: '', switch: sw, telnetPort: '', user: '', password: '', key })

const KIND_OPTIONS = (['rtac', 'relay', 'pc', 'other'] as const).map((value) => ({ value, label: KIND_LABEL[value] }))

/** The table is read fresh on open, never from a scan — saving is a
 *  whole-table replace, and a scan that failed has no table to hand over. */
function BenchModal({
  switches,
  onClose,
  onSaved,
}: {
  switches: TestSwitch[]
  onClose: () => void
  onSaved: (devices: BenchDevice[]) => void
}) {
  const first = switches[0]?.ip ?? ''
  const [nextKey, setNextKey] = useState(1000)
  const [draft, setDraft] = useState<DraftDevice[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [card, setCard] = useState(cardPort)
  const { run, busy, error } = useAction()
  const toDraft = (d: BenchDevice, key: number): DraftDevice =>
    ({ ...d, switch: d.switch ?? first, telnetPort: d.telnetPort ? String(d.telnetPort) : '', user: d.user ?? '', password: d.password ?? '', key })
  useEffect(() => {
    fetchBenchDevices().then(
      (devices) => setDraft(devices.length
        ? [...devices].sort((x, y) => Number(x.port) - Number(y.port)).map(toDraft)
        : [blank(0, first)]),
      (err) => setLoadError(errorMessage(err)),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const set = (key: number, patch: Partial<DraftDevice>) =>
    setDraft((current) => current && current.map((d) => (d.key === key ? { ...d, ...patch } : d)))
  const csvInput = useRef<HTMLInputElement>(null)
  const filled = (rows: DraftDevice[]): BenchDevice[] => rows
    .filter((d) => d.id.trim() || d.networkIp.trim() || d.port.trim())
    .map(({ id, kind, networkIp, port, switch: sw, telnetPort, user, password }) => ({
      id, kind, networkIp, port: sw ? port : '', switch: sw,
      ...(kind === 'relay' && telnetPort.trim() ? { telnetPort: Number(telnetPort) } : {}),
      ...((kind === 'rtac' || kind === 'pc') && user?.trim() ? { user: user.trim() } : {}),
      ...((kind === 'rtac' || kind === 'relay') && password?.trim() ? { password: password.trim() } : {}),
    }))
  const save = () => run(async () => {
    if (!draft) return
    const devices = await saveBenchDevices(filled(draft))
    if (card !== cardPort()) await saveSettings({ [CARD_KEY]: card })
    onSaved(devices)
  })
  // An import replaces the table on screen; Save still checks and stores it.
  const importCsv = (file: File) => run(async () => {
    const rows = benchFromCsv(await file.text())
    setDraft(rows.length ? rows.map((d, i) => toDraft(d, nextKey + i)) : [blank(nextKey, first)])
    setNextKey((k) => k + rows.length + 1)
  })
  const exportCsv = () => {
    if (!draft) return
    const url = URL.createObjectURL(new Blob([benchToCsv(filled(draft))], { type: 'text/csv' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'bench-devices.csv'
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
  const switchOptions = [...switches.map((s) => ({ value: s.ip, label: s.name })), { value: '', label: 'None' }]
  const add = (sw: string) => {
    setDraft((current) => current && [...current, blank(nextKey, sw)])
    setNextKey((k) => k + 1)
  }
  // One section per switch, then the devices on none (and any naming a
  // switch no longer listed).
  const known = new Set(switches.map((s) => s.ip))
  const groups = [
    ...switches.map((sw) => ({ key: sw.ip, name: sw.name, ip: sw.ip, rows: (draft ?? []).filter((d) => d.switch === sw.ip) })),
    { key: '', name: 'No switch', ip: '', rows: (draft ?? []).filter((d) => !known.has(d.switch)) },
  ]

  return (
    <Modal title="Bench devices" onClose={onClose} locked={busy} className="testnet-bench-modal">
      {loadError && <div className="modal-error">{loadError}</div>}
      {draft && (<>
      <div className="testnet-bench">
        <div className="testnet-bench-row head">
          <span>Port</span>
          <span>Identifier</span>
          <span>Kind</span>
          <span>Network IP</span>
          <span>Switch</span>
          <span>Telnet</span>
          <span>User</span>
          <span>Password</span>
          <span />
        </div>
        {groups.map(({ key, name, ip, rows }) => (
          <section key={key} className="testnet-bench-group">
            <header className="testnet-bench-switch">
              <span className="testnet-bench-swname">{name}</span>
              {ip && <span className="mono dim">{ip}</span>}
              <span className="dim">{rows.length} {rows.length === 1 ? 'device' : 'devices'}</span>
            </header>
            {rows.map((d) => {
              const relay = d.kind === 'relay'
              const rtac = d.kind === 'rtac'
              return (
                <div key={d.key} className="testnet-bench-row">
                  {d.switch ? (
                    <input className="testnet-cell mono" value={d.port} aria-label="Port"
                      onChange={(e) => set(d.key, { port: e.target.value })} />
                  ) : <span className="testnet-cell-none">—</span>}
                  <input className="testnet-cell strong" value={d.id} aria-label="Identifier"
                    onChange={(e) => set(d.key, { id: e.target.value })} />
                  <select className={`testnet-cell kind ${d.kind}`} value={d.kind} aria-label="Kind"
                    onChange={(e) => set(d.key, { kind: e.target.value as BenchDevice['kind'] })}>
                    {KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  <input className="testnet-cell mono" value={d.networkIp} aria-label="Network IP"
                    onChange={(e) => set(d.key, { networkIp: e.target.value })} />
                  <select className="testnet-cell switch" value={known.has(d.switch) ? d.switch : ''} aria-label="Switch"
                    onChange={(e) => set(d.key, { switch: e.target.value })}>
                    {switchOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                  {relay ? (
                    <input className="testnet-cell mono" value={d.telnetPort} placeholder="23" aria-label="Telnet port"
                      onChange={(e) => set(d.key, { telnetPort: e.target.value })} />
                  ) : <span />}
                  {rtac || d.kind === 'pc' ? (
                    <input className="testnet-cell mono" value={d.user ?? ''} placeholder={rtac ? 'SEL' : ''} spellCheck={false}
                      aria-label={rtac ? 'Web login user' : 'Remote Desktop user'} onChange={(e) => set(d.key, { user: e.target.value })} />
                  ) : <span />}
                  {relay || rtac ? (
                    <input className="testnet-cell mono" value={d.password ?? ''} placeholder={relay ? 'OTTER' : 'SEL'} spellCheck={false}
                      aria-label={relay ? 'Level 1 password' : 'Web login password'}
                      onChange={(e) => set(d.key, { password: e.target.value })} />
                  ) : <span />}
                  <RowAction kind="delete" title="Remove"
                    onClick={() => setDraft((current) => current && current.filter((x) => x.key !== d.key))} />
                </div>
              )
            })}
            <button className="testnet-bench-add" onClick={() => add(ip)}>+ Add device</button>
          </section>
        ))}
      </div>
      <div className="testnet-bench-card">
        <span className="testnet-bench-swname">RTAC card port</span>
        <select className="testnet-cell" value={card} aria-label="RTAC card port"
          onChange={(e) => setCard(e.target.value)}>
          {CARD_CHOICES.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </div>
      <div className="testnet-bench-foot">
        <input ref={csvInput} type="file" accept=".csv,text/csv" style={{ display: 'none' }}
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) importCsv(file)
            e.target.value = ''
          }} />
        <Button onClick={() => csvInput.current?.click()} disabled={busy}>Import CSV…</Button>
        <Button onClick={exportCsv}>Export CSV</Button>
        <span className="testnet-spacer" />
        {error && <span className="tool-error">{error}</span>}
        <Button variant="primary" onClick={save} disabled={busy}>Save</Button>
      </div>
      </>)}
    </Modal>
  )
}
