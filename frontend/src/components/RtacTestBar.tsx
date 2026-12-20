// The bar above an open RTAC test plan (*.rtactest.json): which bench RTAC,
// Run, and — once a run finishes — its result and the report it saved. Run
// is the whole thing: the backend loads the plan's RTAC export first when
// the RTAC is not already running that version.
// The run itself is an ordinary job (the tasks list shows it, with Stop);
// backend/services/rtacTests.js does the work.

import { useEffect, useState } from 'react'

import { fetchBenchDevices, fetchJob, fetchRtacTestPlan, runRtacTest } from '../api'
import { useFetch } from '../lib/useFetch'
import { useJob } from '../lib/jobs'
import { Button, Select } from './ui'

const PLAN = /\.rtactest\.json$/i

/** Whether `name` is a test plan, which gets this bar. */
export function isRtacTestPlan(name: string): boolean {
  return PLAN.test(name)
}

interface RunResult {
  report: string
  summary: { total: number; pass: number; fail: number; error: number; skipped: number }
  aborted: boolean
}

export function RtacTestBar({
  project,
  path,
  onOpenFile,
}: {
  project: string
  path: string
  onOpenFile?: (path: string) => void
}) {
  const { data: plan, error: planError } = useFetch(() => fetchRtacTestPlan(project, path), [project, path])
  const { data: devices } = useFetch(() => fetchBenchDevices(), [])
  const rtacs = (devices ?? []).filter((d) => d.kind === 'rtac').map((d) => d.id)
  const [device, setDevice] = useState('')
  const [jobId, setJobId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<RunResult | null>(null)
  const job = useJob(jobId)
  const running = job?.status === 'running'

  // The plan's own RTAC, until one is picked.
  const chosen = device || plan?.device || ''

  // The finished run's summary comes with the job's result.
  useEffect(() => {
    if (!jobId || job?.status !== 'done') return
    let live = true
    fetchJob(jobId).then((j) => { if (live) setResult((j.result as RunResult) ?? null) }, () => {})
    return () => { live = false }
  }, [jobId, job?.status])

  const run = async () => {
    setError(null)
    setResult(null)
    try {
      setJobId((await runRtacTest(project, path, chosen)).job)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const s = result?.summary
  const failed = job?.status === 'error' ? job.error : error
  return (
    <div className="rtest-bar">
      <span className="rtest-title">
        {planError ? <span className="rtest-bad">{planError}</span> : plan ? `${plan.title} · ${plan.tests} test${plan.tests === 1 ? '' : 's'}` : 'Test plan'}
      </span>
      {plan?.rtac && (
        <span className="rtest-rtac" title={`Run loads ${plan.rtac} onto the RTAC first, unless it is already running that version`}>
          on {plan.rtac.split('/').pop()}
        </span>
      )}
      <span className="rtest-spacer" />
      {running && <span className="rtest-status">{job?.log.at(-1) ?? 'Running…'}</span>}
      {!running && failed && <span className="rtest-status rtest-bad">{failed}</span>}
      {!running && s && (
        <span className={`rtest-status ${s.fail || s.error || result?.aborted ? 'rtest-bad' : 'rtest-good'}`}>
          {result?.aborted ? 'Stopped' : `${s.pass} of ${s.total} passed`}
          {' · '}
          <button type="button" className="rtest-link" onClick={() => onOpenFile?.(result!.report)}>Open report</button>
        </span>
      )}
      <Select
        value={chosen}
        onChange={setDevice}
        placeholder="Pick an RTAC"
        options={chosen && !rtacs.includes(chosen) ? [chosen, ...rtacs] : rtacs}
        disabled={running}
        variant="action"
      />
      <Button variant="primary" onClick={run} disabled={!plan || !chosen || running}>
        {running ? 'Running…' : 'Run'}
      </Button>
    </div>
  )
}
