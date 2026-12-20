// RTAC testing — test plans run against bench RTACs, with results as an HTML
// report in the project. Two steps, each usable from Copilot (agentRtac.js);
// the second is also the Run button on an open plan:
//
// Everything testing makes lives in one folder at the top of the project,
// Testing/ (made on first use): the test copies, the plans Copilot writes,
// and the reports — so the deliverables elsewhere stay untouched.
//
//   inputs  build Testing/"<name> (test).rtac" from an RTAC export: a copy of it
//           with a virtual tag list of test inputs mapped by the Tag
//           Processor onto the tags the logic reads (lib/rtacTest/harness.js).
//           Always rebuilt from the original, so it is a new version each time.
//   run     a plan that names its RTAC export ("rtac") first makes sure the
//           RTAC runs that export as it is now — importing it into AcRTAC
//           (model and firmware from the RTAC's own FID), then uploading and
//           activating it with the Test pane's own jobs — and skips that when
//           the last load put this very version there and nothing has been
//           loaded since (the RTAC's fingerprint). Then it runs the plan
//           (`*.rtactest.json`, lib/rtacTest/plan.js; lib/rtacTest/runner.js)
//           and saves the report as Testing/"<plan> report.html" — each run a
//           new version of it, so earlier runs stay in its history.
//           All of it is one job: Run on a plan is the whole thing.
//
// Bench RTACs only: every device goes through the Test pane's device table.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { copyEntry } from '../lib/fs.js';
import { httpError } from '../lib/http.js';
import { applyTestInputs } from '../lib/rtacTest/harness.js';
import { parsePlan } from '../lib/rtacTest/plan.js';
import { reportHtml } from '../lib/rtacTest/report.js';
import { runPlan } from '../lib/rtacTest/runner.js';

const PLAN_EXT = /\.rtactest\.json$/i;
const TEST_SUFFIX = ' (test)';
/** The project's testing folder: test copies, plans and reports. */
const TESTING = 'Testing';

const clean = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.?\/+/, '').trim();

/** "SEL-3555-R151-V0-Z…" → { model: '3555', firmware: 'R151' }, or null. */
function hardwareOf(fid) {
  const m = /SEL-(\d{4})-(R\d{3})/i.exec(String(fid ?? ''));
  return m ? { model: m[1], firmware: m[2].toUpperCase() } : null;
}

/** Resolves with the job's result once it settles; rejects with its error. */
function settled(jobs, id, signal = null) {
  return new Promise((resolve, reject) => {
    const look = () => {
      const job = jobs.get(id);
      if (!job) return reject(new Error('the job disappeared'));
      if (job.status === 'done') return resolve(job.result);
      if (job.status === 'error') return reject(new Error(job.error));
      if (signal?.aborted) return reject(new Error('Aborted'));
      setTimeout(look, 500);
    };
    look();
  });
}

/** Make Testing/ when the project has none yet. */
async function testingFolder(files) {
  try {
    await files.createFolder('', TESTING);
  } catch (err) {
    if (err?.status !== 409) throw err; // already there
  }
  return TESTING;
}

class RtacTestService {
  #writing = Promise.resolve();

  constructor({ projects, rtac, jobs, acrtac, dataDir = null }) {
    this.stateFile = dataDir ? path.join(dataDir, 'rtac-tests.json') : null;
    this.projects = projects;
    this.rtac = rtac;
    this.jobs = jobs;
    this.acrtac = acrtac;
  }

  // --- inputs ------------------------------------------------------------------

  /**
   * Build the test copy of RTAC export `rtacPath` with `inputs`
   * ([{ name, type, target, targetType? }]). Returns the copy's path and what
   * a plan writes for each input.
   */
  async testInputs(project, { rtac: rtacPath, inputs, list } = {}) {
    const { files } = await this.projects.bundle(project);
    const source = clean(rtacPath);
    if (!source) throw httpError(400, 'rtac (the RTAC export in the project) is required');
    const { absolute, isDirectory } = await files.identify(source);
    if (!isDirectory || !/\.rtac$/i.test(source)) throw httpError(400, `${source} is not an RTAC export (a .rtac folder)`);
    const name = path.posix.basename(source);
    const stem = name.replace(/\.rtac$/i, '');
    if (stem.endsWith(TEST_SUFFIX)) {
      throw httpError(400, `${source} is already a test copy — give the original, ${stem.slice(0, -TEST_SUFFIX.length)}.rtac`);
    }
    const copyName = `${stem}${TEST_SUFFIX}.rtac`;
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'projector-rtactest-'));
    try {
      const work = path.join(scratch, copyName);
      await copyEntry(absolute, work);
      let added;
      try {
        added = await applyTestInputs(work, { inputs, list: list || undefined });
      } catch (err) {
        throw httpError(400, err.message);
      }
      const note = `Test inputs ${added.list}: ${added.inputs.map((i) => i.name).join(', ')} (from ${name})`;
      const folder = await testingFolder(files);
      await files.placeEntry(folder, copyName, note, (target) => copyEntry(work, target), { directory: true });
      return { path: `${folder}/${copyName}`, ...added, note };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  // --- load (part of a run) ------------------------------------------------------

  /**
   * Make sure `io.device` runs RTAC export `entry`, as it is now: import it
   * into AcRTAC (model and firmware from the RTAC's FID) and load and
   * activate it — unless the last load put exactly this version there and
   * the RTAC's fingerprint says nothing else has been loaded since.
   */
  async #ensureLoaded(handle, { project, files, entry, io }) {
    const { key } = await files.identify(entry);
    const now = await io.fingerprint().catch(() => null);
    const was = (await this.#readState()).loaded[io.device];
    if (was && was.project === project && was.path === entry && was.key === key && now && was.fingerprint === now) {
      handle.log(`${io.device} is already running ${was.name} (this version of ${entry}) — not reloading.`);
      return;
    }
    const hw = hardwareOf(await io.fid().catch(() => null));
    if (!hw) throw new Error(`could not read ${io.device}'s model and firmware from its FID`);
    // AcRTAC names: letters, digits and _; one per version of the copy, so a
    // rebuilt copy never collides with the project an earlier load made.
    const stem = path.posix.basename(entry).replace(/\.rtac$/i, '').replace(/ \(test\)$/i, '_TEST').replace(/[^A-Za-z0-9_]+/g, '_');
    const naming = await this.#updateState((state) => {
      const n = (state.names[`${project}/${entry}`] ??= { key: null, n: 0 });
      if (n.key !== key) Object.assign(n, { key, n: n.n + 1 });
      return n.n;
    });
    const dbName = `${stem}_${naming}`;
    handle.log(`Loading ${entry} first: ${io.device} is an SEL-${hw.model} on ${hw.firmware}.`);
    handle.log(`Importing it into AcRTAC as ${dbName}…`);
    const imported = await this.acrtac.import(files, { items: [{ path: entry, name: dbName }], deviceType: hw.model, firmware: hw.firmware });
    await settled(this.jobs, imported.job, handle.signal);
    handle.log(`Loading ${dbName} on ${io.device} and activating it…`);
    const uploaded = await this.rtac.uploadDatabase({ device: io.device, project: dbName, activate: true });
    await settled(this.jobs, uploaded.job, handle.signal);
    const fingerprint = await io.fingerprint().catch(() => null);
    await this.#updateState((state) => {
      state.loaded[io.device] = { project, path: entry, key, name: dbName, fingerprint, at: new Date().toISOString() };
    });
    handle.log(`${dbName} is running on ${io.device}.`);
  }

  // What was last loaded where, and the AcRTAC name counter per test copy —
  // kept across restarts so a re-run does not reload.
  async #readState() {
    if (!this.stateFile) return (this.memory ??= { loaded: {}, names: {} });
    try {
      const parsed = JSON.parse(await readFile(this.stateFile, 'utf8'));
      return { loaded: parsed.loaded ?? {}, names: parsed.names ?? {} };
    } catch {
      return { loaded: {}, names: {} };
    }
  }

  async #updateState(change) {
    const run = this.#writing.then(async () => {
      const state = await this.#readState();
      const out = change(state);
      if (this.stateFile) await writeFile(this.stateFile, JSON.stringify(state, null, 2));
      return out;
    });
    this.#writing = run.catch(() => {});
    return run;
  }

  // --- run ---------------------------------------------------------------------

  /** Parse the plan at `planPath`; throws 400 with the first problem. */
  async readPlan(project, planPath) {
    const { files } = await this.projects.bundle(project);
    const at = clean(planPath);
    if (!PLAN_EXT.test(at)) throw httpError(400, `${at} is not a test plan (a .rtactest.json file)`);
    try {
      return { files, path: at, plan: parsePlan(await files.readText(at)) };
    } catch (err) {
      if (err?.status) throw err;
      throw httpError(400, `${at}: ${err.message}`);
    }
  }

  /** Run plan `planPath` on `device` (or the plan's own) as a job. */
  async run(project, { plan: planPath, device } = {}) {
    const { files, path: at, plan } = await this.readPlan(project, planPath);
    const target = String(device ?? '').trim() || plan.device;
    if (!target) throw httpError(400, 'which RTAC? Put "device" in the plan or name one');
    const io = await this.rtac.tagIo(target);
    if (plan.rtac) {
      const { isDirectory } = await files.identify(plan.rtac).catch(() => ({ isDirectory: false }));
      if (!isDirectory || !/\.rtac$/i.test(plan.rtac)) throw httpError(400, `${at}: "rtac" ${plan.rtac} is not an RTAC export (a .rtac folder) in the project`);
    }
    const reportName = path.posix.basename(at).replace(PLAN_EXT, ' report.html');
    const reportPath = `${TESTING}/${reportName}`;
    const job = this.jobs.start(`Test ${plan.title} on ${io.device}`, async (handle) => {
      if (plan.rtac) await this.#ensureLoaded(handle, { project, files, entry: plan.rtac, io });
      const result = await runPlan(plan, io, { device: io.device, signal: handle.signal, log: handle.log });
      const s = result.summary;
      const verdict = result.aborted ? 'stopped' : `${s.pass}/${s.total} passed`;
      const note = `Test run on ${io.device}: ${verdict}`;
      await files.placeEntry(await testingFolder(files), reportName, note, (file) =>
        writeFile(file, reportHtml(result, { planPath: at, project })));
      handle.log(`${verdict} — report: ${reportPath}`);
      return { report: reportPath, summary: s, aborted: result.aborted, failed: failures(result) };
    }, { meta: { type: 'rtac-test-run', project, path: at, device: io.device } });
    return { job: job.id, report: reportPath };
  }

  /** Wait for job `id` to settle (for the agent's tools). */
  wait(id) {
    return settled(this.jobs, id);
  }
}

/** The tests that did not pass, with the step that stopped each. */
function failures(result) {
  return result.tests.filter((t) => t.status === 'fail' || t.status === 'error').map((t) => {
    const step = t.steps.find((s) => s.status === 'fail' || s.status === 'error');
    return { id: t.id, name: t.name, status: t.status, detail: step?.detail ?? '' };
  });
}

export { RtacTestService, hardwareOf };
