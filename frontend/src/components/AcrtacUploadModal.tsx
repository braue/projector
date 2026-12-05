// Upload AcRTAC database projects to one or several bench RTACs — the card
// menu's Upload. Each RTAC gets its own project (picked for it when the
// database has one named like what it runs now; blank skips it), in the
// order listed: the backend exports them once, then sends one RTAC after
// another as one queued job (services/rtac.js uploadDatabase).

import { useMemo, useState } from 'react'

import { uploadRtacDatabaseProjects } from '../api'
import { useAcrtacProjects } from '../lib/acrtacProjects'
import { useAction } from '../lib/useAction'
import { Button, Checkbox, Modal, Spinner } from './ui'

export function AcrtacUploadModal({
  devices,
  running,
  onClose,
}: {
  devices: string[]
  /** The project each RTAC runs now, if read. */
  running: Map<string, string | null>
  onClose: () => void
}) {
  const { projects, loading, error: listError } = useAcrtacProjects()
  const [order, setOrder] = useState(devices)
  const [picked, setPicked] = useState<Map<string, string>>(new Map())
  const [activate, setActivate] = useState(true)
  const { run, busy, error } = useAction()

  // A row's project: what was picked, else the database project named like
  // the one it runs, else none. Compared as the RTAC stores names (anything
  // outside A-Z 0-9 _ . - becomes _, case aside): "Station A" runs as Station_A.
  const asStored = (name: string) => name.replace(/[^A-Za-z0-9_.-]/g, '_').toLowerCase()
  const byStored = useMemo(() => new Map((projects ?? []).map((p) => [asStored(p), p])), [projects])
  const projectOf = (id: string) => picked.get(id) ?? byStored.get(asStored(running.get(id) ?? '')) ?? ''
  const items = order.map((device) => ({ device, project: projectOf(device) })).filter((x) => x.project)

  const move = (i: number, by: number) => setOrder((o) => {
    const next = [...o]
    const [row] = next.splice(i, 1)
    next.splice(i + by, 0, row)
    return next
  })
  const go = () => run(async () => {
    await uploadRtacDatabaseProjects({ items, activate })
    onClose()
  })

  return (
    <Modal title={devices.length > 1 ? `Upload to ${devices.length} RTACs` : `Upload to ${devices[0]}`}
      onClose={onClose} locked={busy} className="acrtac-upload-modal">
      <div className="acrtac-upload">
        {listError && <div className="modal-error">{listError}</div>}
        <div className="acrtac-upload-rows">
          {order.map((id, i) => (
            <div key={id} className="acrtac-upload-row">
              <span className="acrtac-upload-n dim">{i + 1}</span>
              <span className="acrtac-upload-id">{id}</span>
              <span className="acrtac-upload-now dim mono" title="Running now">{running.get(id) ?? '—'}</span>
              <select className="ui-select" value={projectOf(id)} disabled={!projects} aria-label={`Project for ${id}`}
                onChange={(e) => setPicked((m) => new Map(m).set(id, e.target.value))}>
                <option value="">{projects ? 'Skip' : loading ? 'Loading…' : 'No projects'}</option>
                {(projects ?? []).map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              {order.length > 1 && (
                <span className="acrtac-upload-move">
                  <button className="rtacp-mini" disabled={i === 0} title="Earlier" onClick={() => move(i, -1)}>↑</button>
                  <button className="rtacp-mini" disabled={i === order.length - 1} title="Later" onClick={() => move(i, 1)}>↓</button>
                </span>
              )}
            </div>
          ))}
        </div>
        {error && <div className="modal-error">{error}</div>}
        <div className="testnet-upload-bar">
          <label className="rtacp-check">
            <Checkbox checked={activate} onChange={setActivate} />
            Activate
          </label>
          <span className="testnet-spacer" />
          <Button variant="primary" disabled={busy || !items.length} onClick={go}>
            {busy ? <Spinner />
              : `${activate ? 'Upload and activate' : 'Upload'}${items.length > 1 ? ` · ${items.length}` : ''}`}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
