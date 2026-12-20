import { useEffect, useState } from 'react'

import { abortJob, clearFinishedJobs, dismissJob, retryJob } from '../api'
import { useJobs } from '../lib/jobs'
import { useAction } from '../lib/useAction'
import { useDismiss } from '../lib/useDismiss'
import type { ToolJob } from '../types'
import { Spinner } from './ui'

// Everything the backend is working on, in one place: a button at the right
// of the title bar, always there ("No tasks" when idle), that
// opens a list of it — tool runs, AcRTAC downloads/imports/opens, uploads.
// It is the ONLY place work in progress shows: the file tree draws files,
// never spinners or pending rows; a failed download is retried from here.
// Each row shows what it is waiting on or its latest log line; clicking a row
// shows its log. A running row can be aborted (■) — timeouts are long, so a
// job that goes wrong early is stopped here rather than waited out. Finished
// rows stay until dismissed (or aged out by the backend), so a failure that
// happened while you were elsewhere is still there to read.

function elapsed(job: ToolJob, now: number): string {
  const from = Date.parse(job.startedAt)
  const to = job.endedAt ? Date.parse(job.endedAt) : now
  const s = Math.max(0, Math.round((to - from) / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

function StatusMark({ job }: { job: ToolJob }) {
  if (job.status === 'done') return <span className="tasks-mark ok">✓</span>
  if (job.status === 'error') return <span className="tasks-mark bad">✕</span>
  if (job.waiting) return <span className="tasks-mark wait" title={job.waiting}>⏸</span>
  return <Spinner />
}

export function TasksPopover() {
  const jobs = useJobs()
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  // Failures the user hasn't opened the list to see yet turn the button red.
  const [seenFailures, setSeenFailures] = useState<Set<string>>(new Set())
  const wrap = useDismiss<HTMLDivElement>(open, () => setOpen(false), { escape: true })
  // Abort / retry / dismiss / clear: a refusal (the job already settled, the
  // backend restarted) says so instead of the click doing nothing.
  const action = useAction()

  const running = jobs.filter((job) => job.status === 'running')
  const failed = jobs.filter((job) => job.status === 'error')
  const unseenFailures = failed.filter((job) => !seenFailures.has(job.id))

  // Tick the elapsed times while something runs and the list is up.
  useEffect(() => {
    if (!open || !running.length) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [open, running.length])

  useEffect(() => {
    if (open) setSeenFailures(new Set(failed.map((job) => job.id)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, failed.length])

  const newestFirst = [...jobs].reverse()
  // The words always say what happened; red only means "not looked at yet".
  const summary = !jobs.length
    ? 'No tasks'
    : running.length
      ? `${running.length} running`
      : failed.length
        ? `${failed.length} failed${jobs.length > failed.length ? ` · ${jobs.length - failed.length} done` : ''}`
        : `${jobs.length} done`

  return (
    <div className="tasks" ref={wrap}>
      {open && (
        <div className="tasks-popover" role="dialog" aria-label="Tasks">
          <div className="tasks-head">
            <span className="t">Tasks</span>
            {jobs.length > running.length && (
              <button className="tasks-link" onClick={() => action.run(clearFinishedJobs)}>
                Clear finished
              </button>
            )}
          </div>
          {action.error && <div className="tasks-alert">{action.error}</div>}
          {!jobs.length && (
            <div className="tasks-none">
              Nothing running. RTAC reads, uploads and exports, AcRTAC downloads and tool runs show up here.
            </div>
          )}
          <ul className="tasks-list">
            {newestFirst.map((job) => {
              const isOpen = expanded === job.id
              const detail = job.status === 'error' ? job.error
                : job.waiting ?? job.log.at(-1) ?? (job.status === 'running' ? 'Starting…' : 'Finished')
              return (
                <li key={job.id} className={`tasks-item tasks-${job.status}`}>
                  <button className="tasks-row" onClick={() => setExpanded(isOpen ? null : job.id)}
                    title={isOpen ? 'Hide the log' : 'Show the log'}>
                    <StatusMark job={job} />
                    <span className="tasks-text">
                      <span className="tasks-label">{job.label}</span>
                      <span className="tasks-detail">{detail}</span>
                    </span>
                    <span className="tasks-time">{elapsed(job, now)}</span>
                  </button>
                  {job.status === 'running' && (
                    <span className="tasks-actions">
                      <button className="abort" title="Abort" onClick={() => action.run(() => abortJob(job.id))}>■</button>
                    </span>
                  )}
                  {job.status !== 'running' && (
                    <span className="tasks-actions">
                      {job.retryable && (
                        <button title="Try again" onClick={() => action.run(() => retryJob(job.id))}>↻</button>
                      )}
                      <button title="Dismiss" onClick={() => action.run(() => dismissJob(job.id))}>✕</button>
                    </span>
                  )}
                  {isOpen && (
                    <div className="tasks-log">
                      {job.log.length
                        ? job.log.slice(-60).map((line, i) => <div key={i}>{line}</div>)
                        : <div className="tasks-empty">Nothing logged yet.</div>}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <button
        className={`titlebar-pill tasks-button${unseenFailures.length && !running.length ? ' bad' : ''}`}
        onClick={() => setOpen((value) => !value)}
        title={open ? 'Hide tasks' : 'Show tasks'}
      >
        {running.length ? <Spinner /> : failed.length ? <span>✕</span> : jobs.length ? <span>✓</span> : null}
        <span>{summary}</span>
      </button>
    </div>
  )
}
