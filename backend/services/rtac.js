// One bench RTAC, through its JSON API (lib/rtacApi.js) — what the Test pane's
// RTAC window shows and does, by bench identifier ("3555-1"):
//
//   overview      identity, status, the active project's system settings, and
//                 whether its fingerprint moved since Projector last loaded it
//   connections   the active project's connections, Online / Offline / Disabled
//   tags          the logic engine's symbols: listed by name, followed live
//                 (a symbol group streamed over SSE, or polled), written
//   watch lists   the tags a window follows, kept per RTAC project name
//   projects      the stored .exp files: upload (from the tree, disk, or the
//                 AcRTAC database, exported to an .exp first), activate,
//                 reload, delete; the running one read into the AcRTAC
//                 database and opened there (Read)
//
// selacrtac never talks to an RTAC: it only exports and imports .exp files
// on this machine (py/acrtac_bridge.py) and opens the GUI (acrtac_open.py).
//   network       interfaces (link, MAC, counters) and open ports
//   firmware      one .upg staged and upgraded on one or several RTACs in turn,
//                 each followed until it answers again with a new FID
//   reboot        one or several RTACs at once, through the web page (the API
//                 has no reboot), each followed over the API until it is back
//
// The slow writes are jobs (meta.type test-upload / test-command /
// test-read / test-firmware / test-reboot, meta.device or meta.devices) so cards and the tasks popover
// follow them. The bench table and its last scan are TestNetworkService's.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_RELEASES_DIR, listReleases, parseFirmware, pickRelease } from '../lib/firmwareReleases.js';
import { runStdinBridge } from '../lib/acrtac/pythonClient.js';
import { httpError } from '../lib/http.js';
import { JsonFile } from '../lib/jsonFile.js';
import { RtacApi } from '../lib/rtacApi.js';

const TOOL = 'test-network';
const ACRTAC_BRIDGE = 'acrtac_bridge.py';
const OPEN_SCRIPT = 'acrtac_open.py';
const EXPLAIN = {
  python: 'Python was not found on PATH — AcRTAC needs it.',
  selacrtac: 'Python is installed but the selacrtac package is missing, so AcRTAC cannot be used from here.',
};
const SYMBOL_LIST_MAX = 100_000;
const WATCH_MAX = 200;
const TIMING = {
  pollMs: 1000,
  retryMs: 3000,
  commandPollMs: 1000,
  commandMisses: 30,
  // Activate / Reload: a backstop like the AcRTAC bridge's, not a
  // schedule — a stuck one is aborted from the tasks popover. (30 consecutive
  // failed polls, commandMisses, still end it early.)
  commandTimeoutMs: 3 * 60 * 60_000,
  // selacrtac often fails once and works the next time: each export / import
  // gets this many tries, a fresh AcRTAC session each (back in the
  // machine-wide queue), this far apart.
  acrtacAttempts: 3,
  acrtacRetryMs: 5000,
  // Firmware: give the RTAC time to start rebooting, then look every so often.
  upgradeSettleMs: 20_000,
  upgradePollMs: 10_000,
  upgradeTimeoutMs: 45 * 60_000,
  // Answering with the old FID this long after Upgrade without ever going
  // away: it never restarted.
  upgradeNoRestartMs: 10 * 60_000,
  // Reboot: the 3350 capture dropped off in about a second and answered
  // again a minute later.
  rebootPollMs: 3000,
  rebootGoneMs: 2 * 60_000,
  rebootTimeoutMs: 15 * 60_000,
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error('Aborted'));
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    reject(new Error('Aborted'));
  }, { once: true });
});

const message = (err) => err?.message ?? String(err);
/** 180 minutes → "3 hours", 45 → "45 minutes". */
const duration = (ms) => (ms % 3_600_000 === 0 ? `${ms / 3_600_000} hour${ms === 3_600_000 ? '' : 's'}` : `${Math.round(ms / 60_000)} minutes`);

/** The name an .exp is stored under on the RTAC (as py/sel_web.py's
 *  rtac_file_name): the stem is the RTAC's name for the project, and rides
 *  in URLs and a multipart header, so anything outside [A-Za-z0-9_.-] is _. */
function rtacFileName(file) {
  const stem = path.basename(String(file)).replace(/\.exp$/i, '');
  return `${[...stem].map((c) => (/^[A-Za-z0-9_.-]$/.test(c) ? c : '_')).join('')}.exp`;
}

const stemOf = (file) => String(file).replace(/^\/+/, '').replace(/\.exp$/i, '');

/** A symbol read's value: {Name, Value} or the value itself. */
function valueOf(reply) {
  if (reply && typeof reply === 'object' && !Array.isArray(reply) && 'Value' in reply) return reply.Value;
  return reply;
}

const SCAN_FID_MS = 8000;

/** The firmware identity a device reports (FID string), or null. */
const fidOf = (id) => id?.FID?.Raw ?? null;

class RtacService {
  #clients = new Map();
  // The AcRTAC queue's tail (#takeTurn).
  #turns = Promise.resolve();
  #inLine = 0;

  constructor({
    dataDir, jobs, events = null, testNetwork, projects = null, workspace = null, client = null,
    acrtac = null, catalog = null, timing = {},
  }) {
    this.t = { ...TIMING, ...timing };
    // AcRTAC on this machine (export / import an .exp, open the GUI).
    this.acrtac = acrtac ?? runStdinBridge;
    this.catalog = catalog;
    this.jobs = jobs;
    this.events = events;
    this.testNetwork = testNetwork;
    this.projects = projects;
    this.workspace = workspace;
    this.makeClient = client ?? ((host, auth) => new RtacApi(host, auth));
    // Per device: the fingerprint just after Projector last activated a
    // project there, to tell when someone has changed it since.
    this.marks = new JsonFile(path.join(dataDir, 'test-network', 'rtac-marks.json'), {
      label: 'the RTAC load marks',
      empty: () => ({}),
      clean: (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
    });
    // Tags followed in the window, per RTAC project name.
    this.watches = new JsonFile(path.join(dataDir, 'test-network', 'watch-lists.json'), {
      label: 'the RTAC watch lists',
      empty: () => ({}),
      clean: (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
    });
  }

  // --- devices -------------------------------------------------------------------

  async #device(rawId) {
    const id = String(rawId ?? '').trim();
    if (!id) throw httpError(400, 'device is required');
    const device = (await this.testNetwork.devices()).find((d) => d.id === id);
    if (!device) throw httpError(404, `${id} is not in the bench device table`);
    if (device.kind !== 'rtac' || !device.networkIp) throw httpError(400, `${id} is not an RTAC`);
    return device;
  }

  /** The device's API session; a changed login makes a new one. */
  #api(device) {
    const auth = { username: device.user || 'SEL', password: device.password || 'SEL' };
    const key = `${auth.username}\n${auth.password}`;
    let entry = this.#clients.get(device.networkIp);
    if (entry?.key !== key) {
      entry?.api.close?.();
      entry = { key, api: this.makeClient(device.networkIp, auth) };
      this.#clients.set(device.networkIp, entry);
    }
    return entry.api;
  }

  /** Drop a device's session (it rebooted; its token died with it). */
  #forget(device) {
    this.#clients.get(device.networkIp)?.api.close?.();
    this.#clients.delete(device.networkIp);
  }

  /** The device's API, by identifier. */
  async #open(rawId) {
    const device = await this.#device(rawId);
    return { device, api: this.#api(device) };
  }

  /** The FID a bench RTAC reports, for a scan's card; null when it doesn't
   *  answer in a few seconds (the card just shows no firmware). */
  async scanFid(device) {
    const timeout = new Promise((resolve) => {
      setTimeout(resolve, SCAN_FID_MS, null).unref?.();
    });
    try {
      return await Promise.race([this.#api(device).id().then(fidOf), timeout]);
    } catch {
      return null;
    }
  }

  /** Bad-gateway errors for what the RTAC said, so the page shows them. */
  static async #relay(work) {
    try {
      return await work();
    } catch (err) {
      if (err?.status && err.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403) {
        throw httpError(err.status === 404 ? 404 : 400, message(err));
      }
      throw httpError(502, message(err));
    }
  }

  #scanRow(id) {
    return this.testNetwork.state().scan?.devices?.find((d) => d.id === id) ?? null;
  }

  #runningProject(id) {
    return this.#scanRow(id)?.project?.name ?? null;
  }

  #rescan() {
    this.testNetwork.scan().catch(() => {});
  }

  // --- overview ------------------------------------------------------------------

  async overview(rawId) {
    const { device, api } = await this.#open(rawId);
    const [id, status, fingerprint, system] = await Promise.allSettled([
      api.id(), api.status(), api.fingerprint(), api.systemSettings(),
    ]);
    const all = [id, status, fingerprint, system];
    if (all.every((r) => r.status === 'rejected')) throw httpError(502, message(id.reason));
    const value = (r) => (r.status === 'fulfilled' ? r.value : null);
    // An endpoint this RTAC's firmware lacks (404) or won't read (405) is
    // just absent — those rows don't show — not an error worth a line.
    const lacking = (r) => r.status === 'rejected' && [404, 405].includes(r.reason?.status);
    const errors = Object.fromEntries([['id', id], ['status', status], ['fingerprint', fingerprint], ['system', system]]
      .filter(([, r]) => r.status === 'rejected' && !lacking(r)).map(([k, r]) => [k, message(r.reason)]));
    const mark = (await this.marks.read())[device.id] ?? null;
    const now = typeof value(fingerprint) === 'string' ? value(fingerprint) : null;
    return {
      device: device.id,
      id: value(id),
      status: value(status),
      fingerprint: now,
      system: value(system),
      errors,
      mark,
      changed: Boolean(mark && now && mark.fingerprint !== now),
    };
  }

  async connections(rawId) {
    const { api } = await this.#open(rawId);
    const list = await RtacService.#relay(() => api.connections());
    return { connections: Array.isArray(list) ? list : [] };
  }

  async network(rawId) {
    const { api } = await this.#open(rawId);
    const [network, ports] = await Promise.allSettled([api.network(), api.ports()]);
    if (network.status === 'rejected' && ports.status === 'rejected') throw httpError(502, message(network.reason));
    return {
      network: network.status === 'fulfilled' ? network.value : null,
      ports: ports.status === 'fulfilled' ? ports.value : null,
      errors: {
        ...(network.status === 'rejected' ? { network: message(network.reason) } : {}),
        ...(ports.status === 'rejected' ? { ports: message(ports.reason) } : {}),
      },
    };
  }

  // --- tags ------------------------------------------------------------------------

  async symbols(rawId, filter) {
    const { api } = await this.#open(rawId);
    const text = String(filter ?? '').trim();
    // A bare word finds names containing it; a pattern with * is the RTAC's.
    const pattern = !text ? '*' : text.includes('*') ? text : `*${text}*`;
    const list = await RtacService.#relay(() => api.symbols(pattern));
    const symbols = (Array.isArray(list) ? list : [])
      .filter((s) => s && typeof s.Name === 'string')
      .map((s) => ({ name: s.Name, type: s.Type ?? null, task: s.Task ?? null }));
    return { symbols: symbols.slice(0, SYMBOL_LIST_MAX), total: symbols.length };
  }

  async writeSymbol(rawId, payload) {
    const { api } = await this.#open(rawId);
    const name = String(payload?.name ?? '').trim();
    if (!name) throw httpError(400, 'tag name is required');
    const value = payload?.value;
    if (!['string', 'number', 'boolean'].includes(typeof value)) throw httpError(400, 'value must be a string, number or true/false');
    if (typeof value === 'number' && !Number.isFinite(value)) throw httpError(400, 'value must be a finite number');
    await RtacService.#relay(() => api.writeSymbol(name, value));
    const after = await api.readSymbol(name).then(valueOf, () => undefined);
    return { name, value: after === undefined ? value : after };
  }

  /** One RTAC's tags on a single connection, for the test runner
   *  (services/rtacTests.js): read (the value, structures as they come),
   *  write, the FID it reports, and its project fingerprint. */
  async tagIo(rawId) {
    const { device, api } = await this.#open(rawId);
    return {
      device: device.id,
      read: (name) => RtacService.#relay(() => api.readSymbol(name)).then(valueOf),
      write: (name, value) => RtacService.#relay(() => api.writeSymbol(name, value)),
      fid: () => api.id().then(fidOf),
      // Changes whenever a different project (or version) is loaded.
      fingerprint: () => api.fingerprint().then((v) => (typeof v === 'string' ? v : null)),
    };
  }

  /** Follow `names` on device `rawId` until `signal` aborts: `onValues`
   *  with [{name, value}] (everything first, then what changed), `onError`
   *  with a line while the RTAC can't be read (it is retried). A symbol
   *  group streamed over SSE where the RTAC allows it, else polled. */
  async watch(rawId, rawNames, { onValues, onError = () => {}, signal }) {
    const { api } = await this.#open(rawId);
    const names = [...new Set((Array.isArray(rawNames) ? rawNames : []).map((n) => String(n).trim()).filter(Boolean))];
    if (!names.length) throw httpError(400, 'no tags to watch');
    if (names.length > WATCH_MAX) throw httpError(400, `at most ${WATCH_MAX} tags at once`);
    let group = null;
    try {
      while (!signal.aborted) {
        try {
          group ??= await api.createGroup(names);
          const { streamed } = await api.streamGroup(group, onValues, signal);
          if (!streamed) {
            while (!signal.aborted) {
              await sleep(this.t.pollMs, signal);
              onValues(await api.readGroup(group));
            }
          }
          // The RTAC ended the stream (a reload): go again.
        } catch (err) {
          if (signal.aborted) break;
          if (group === null && err?.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403) {
            // No groups on this RTAC: read each tag in turn.
            await this.#pollEach(api, names, { onValues, onError, signal });
            break;
          }
          onError(message(err));
          group = null; // a reloaded project forgets its groups
          await sleep(this.t.retryMs, signal).catch(() => {});
        }
      }
    } finally {
      if (group) api.deleteGroup(group).catch(() => {});
    }
  }

  async #pollEach(api, names, { onValues, onError, signal }) {
    const last = new Map();
    while (!signal.aborted) {
      const reads = await Promise.allSettled(names.map((n) => api.readSymbol(n)));
      const changed = [];
      reads.forEach((r, i) => {
        if (r.status !== 'fulfilled') return;
        const value = valueOf(r.value);
        const key = JSON.stringify(value);
        if (last.get(names[i]) !== key) {
          last.set(names[i], key);
          changed.push({ name: names[i], value });
        }
      });
      if (changed.length) onValues(changed);
      const failed = reads.find((r) => r.status === 'rejected');
      if (failed && reads.every((r) => r.status === 'rejected')) onError(message(failed.reason));
      await sleep(this.t.pollMs, signal).catch(() => {});
    }
  }

  async watchList(project) {
    const key = String(project ?? '').trim();
    return { project: key, tags: key ? (await this.watches.read())[key] ?? [] : [] };
  }

  async saveWatchList(project, tags) {
    const key = String(project ?? '').trim();
    if (!key) throw httpError(400, 'an RTAC project name is required');
    if (!Array.isArray(tags)) throw httpError(400, 'tags must be a list');
    const clean = [...new Set(tags.map((t) => String(t).trim()).filter(Boolean))].slice(0, WATCH_MAX);
    const all = await this.watches.read();
    if (clean.length) all[key] = clean;
    else delete all[key];
    await this.watches.write(all);
    return { project: key, tags: clean };
  }

  // --- projects ------------------------------------------------------------------

  async projectFiles(rawId) {
    const { device, api } = await this.#open(rawId);
    const files = await RtacService.#relay(() => api.projects());
    return { files, running: this.#runningProject(device.id) };
  }

  async deleteProject(rawId, file) {
    const { device, api } = await this.#open(rawId);
    const name = String(file ?? '').trim();
    if (!name) throw httpError(400, 'file is required');
    // Never trust a missing or failed scan to mean "nothing runs": read it now.
    let row = this.#scanRow(device.id);
    if (!row || row.error) {
      await this.testNetwork.scan().catch(() => {});
      row = this.#scanRow(device.id);
    }
    if (!row || row.error) throw httpError(409, `can't tell which project ${device.id} is running, so nothing is deleted`);
    if (stemOf(name) === row.project?.name) throw httpError(400, `${stemOf(name)} is running`);
    await RtacService.#relay(() => api.deleteProject(name));
    return this.projectFiles(device.id);
  }

  /** A file the request names: a project tree entry {project, path}. */
  async #treeFile(source) {
    if (!this.projects) throw httpError(400, 'no project store');
    const project = String(source?.project ?? '').trim();
    const rel = String(source?.path ?? '').trim();
    if (!project || !rel) throw httpError(400, 'a project file is required');
    const files = (await this.projects.bundle(project)).files;
    return { file: await files.rawPath(rel), name: path.basename(rel), temp: false };
  }

  /** Upload an .exp (a tree entry, or `upload` — a temp file the route
   *  wrote) to `device` and, with `activate`, activate it — one job. */
  async upload(payload, upload = null) {
    const device = await this.#device(payload?.device).catch(async (err) => {
      if (upload) await rm(upload.path, { force: true });
      throw err;
    });
    const source = upload
      ? { file: upload.path, name: upload.originalname, temp: true }
      : await this.#treeFile(payload?.source);
    if (!/\.exp$/i.test(source.name)) {
      if (source.temp) await rm(source.file, { force: true });
      throw httpError(400, `${source.name} is not an .exp`);
    }
    const name = rtacFileName(source.name);
    const activate = payload?.activate !== false && payload?.activate !== 'false';
    const job = this.jobs.start(`${activate ? 'Load' : 'Upload'} ${stemOf(name)} → ${device.id}`, async (handle) => {
      try {
        return await this.#send(handle, device, source.file, name, activate, 0);
      } finally {
        if (source.temp) await rm(source.file, { force: true });
        this.#rescan();
      }
    }, { meta: { type: 'test-upload', device: device.id, project: stemOf(name) } });
    return { job: job.id };
  }

  /** Wait for the AcRTAC queue: every database upload and Read runs one at
   *  a time, in the order asked (AcRTAC itself does one thing at a time, and
   *  RTACs that talk to each other are loaded in the order picked). Resolves
   *  to the release to call when done. */
  async #takeTurn(handle) {
    let release;
    const mine = new Promise((resolve) => {
      release = resolve;
    });
    const before = this.#turns;
    this.#turns = before.then(() => mine);
    // The tasks popover says it is waiting, not working, until its turn.
    if (this.#inLine++ > 0) handle.waiting?.('Waiting for the RTAC uploads and reads ahead of it…');
    const done = () => {
      this.#inLine -= 1;
      release();
    };
    await Promise.race([before, new Promise((_, reject) => {
      handle.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    })]).catch((err) => {
      done();
      throw err;
    });
    handle.running?.();
    return done;
  }

  /** One selacrtac bridge call, tried again (acrtacAttempts in all) when it
   *  fails in a way another session may not — an export reporting its
   *  project failed counts as failing. `onTry(n)` hears of try 2, 3, …. */
  async #acrtacTry(handle, what, request, onTry = null) {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const out = await this.acrtac(ACRTAC_BRIDGE, request, { job: handle, explain: EXPLAIN });
        const bad = request.command === 'export' ? (out?.results ?? []).find((x) => !x.success) : null;
        if (bad || (request.command === 'export' && !out?.results?.length)) {
          throw new Error(`AcRTAC could not export ${bad?.project ?? request.projects.join(', ')}: ${bad?.error ?? 'no file'}`);
        }
        return out;
      } catch (err) {
        if (handle.signal.aborted || err.permanent || attempt >= this.t.acrtacAttempts) throw err;
        handle.log(`${what} failed (${message(err)}) — trying again (${attempt + 1} of ${this.t.acrtacAttempts})…`);
        onTry?.(attempt + 1);
        await sleep(this.t.acrtacRetryMs, handle.signal);
      }
    }
  }

  /** Upload AcRTAC database projects: `items` [{device, project}] (or one
   *  `device` + `project`) — one job, queued behind any other upload or Read.
   *  Each project is exported to an .exp in its own AcRTAC session, one after
   *  another in send order (never two at once: each also waits its turn in
   *  the machine-wide AcRTAC queue), while the RTACs are sent theirs over the
   *  API one at a time and Activated if asked — so the next export runs while
   *  an earlier RTAC is still loading. A project several RTACs share is
   *  exported once. meta.steps says where each RTAC is (queued, exporting,
   *  sending, activating); one that fails is reported and the next goes on. */
  async uploadDatabase(payload) {
    const raw = Array.isArray(payload?.items) ? payload.items : [{ device: payload?.device, project: payload?.project }];
    if (!raw.length) throw httpError(400, 'pick at least one RTAC');
    const items = await Promise.all(raw.map(async (item) => {
      const device = await this.#device(item?.device);
      const project = String(item?.project ?? '').trim();
      if (!project) throw httpError(400, `${device.id}: project is required`);
      return { device, project };
    }));
    const ids = items.map((x) => x.device.id);
    if (new Set(ids).size !== ids.length) throw httpError(400, 'an RTAC is listed twice');
    const activate = payload?.activate !== false && payload?.activate !== 'false';
    const meta = {
      type: 'test-upload', devices: ids, activate,
      projects: Object.fromEntries(items.map((x) => [x.device.id, x.project])),
      steps: Object.fromEntries(ids.map((id) => [id, 'queued'])), done: [], failed: [], files: {}, tries: {},
    };
    const label = items.length === 1
      ? `${activate ? 'Load' : 'Upload'} ${items[0].project} → ${ids[0]}`
      : `${activate ? 'Load' : 'Upload'} ${items.length} RTACs`;
    const job = this.jobs.start(label, async (handle) => {
      const release = await this.#takeTurn(handle);
      let dir;
      try {
        dir = await mkdtemp(path.join(os.tmpdir(), 'projector-rtac-'));
      } catch (err) {
        release(); // or every later upload / Read waits forever
        throw err;
      }
      const failures = [];
      const fail = (id, err) => {
        meta.steps[id] = 'failed';
        meta.failed.push(id);
        failures.push(`${id}: ${message(err)}`);
        handle.log(`${id}: ✗ ${message(err)}`);
      };
      const stepFor = (project, from, to) => {
        for (const x of items) if (x.project === project && meta.steps[x.device.id] === from) meta.steps[x.device.id] = to;
      };
      // The export line: each project's export starts when the one before
      // it has finished (failed or not), and resolves to its .exp here.
      let exportsDone = Promise.resolve();
      const exported = new Map();
      for (const project of new Set(items.map((x) => x.project))) {
        const file = exportsDone.then(async () => {
          if (handle.signal.aborted) throw new Error('Aborted');
          stepFor(project, 'queued', 'exporting');
          handle.log(`Exporting ${project} from AcRTAC…`);
          let results;
          try {
            results = await this.#acrtacTry(handle, `Exporting ${project}`, {
              command: 'export', projects: [project], format: 'exp', directory: dir,
            }, (n) => {
              for (const x of items) if (x.project === project) meta.tries[x.device.id] = n;
            });
          } catch (err) {
            stepFor(project, 'exporting', 'failed');
            throw err;
          }
          stepFor(project, 'exporting', 'queued');
          return path.join(dir, results.results[0].output);
        });
        file.catch(() => {}); // reported when its RTAC's turn comes
        exported.set(project, file);
        exportsDone = file.then(() => {}, () => {});
      }
      try {
        for (const [i, { device, project }] of items.entries()) {
          let file;
          try {
            file = await exported.get(project);
          } catch (err) {
            if (handle.signal.aborted) throw err;
            fail(device.id, err);
            continue;
          }
          meta.steps[device.id] = 'sending';
          try {
            const sent = await this.#send(handle, device, file, rtacFileName(file), activate,
              i / items.length, 1 / items.length, () => {
                meta.steps[device.id] = 'activating';
              });
            meta.files[device.id] = sent.file;
            meta.steps[device.id] = 'done';
            meta.done.push(device.id);
            if (items.length > 1) handle.log(`${device.id}: ✓ ${project}`);
          } catch (err) {
            if (handle.signal.aborted) throw err;
            fail(device.id, err);
          }
        }
      } finally {
        // An export still running (aborted, or ahead of a failure) finishes
        // or dies before its folder goes.
        await exportsDone;
        await rm(dir, { recursive: true, force: true });
        release();
        this.#rescan();
      }
      if (failures.length) throw new Error(failures.join('; '));
      return items.length === 1
        ? { device: ids[0], project: items[0].project, file: meta.files[ids[0]], activated: activate }
        : { devices: ids, files: meta.files, activated: activate };
    }, { meta });
    return { job: job.id };
  }

  /** Store `file` on the RTAC as `name`, then Activate it if asked; progress
   *  runs from `from` over `span` (to 1 by default). */
  async #send(handle, device, file, name, activate, from, span = 1 - from, onActivate = null) {
    const api = this.#api(device);
    handle.log(`Sending ${name} to ${device.id} at ${device.networkIp}…`);
    const stored = await api.uploadProject(file, name, (p) => handle.progress(from + span * (activate ? p * 0.5 : p)), handle.signal);
    handle.log(`Stored as ${stored}`);
    if (activate) {
      onActivate?.();
      await this.#command(handle, device, api, stemOf(stored), 'Activate', from + span * 0.5, from + span);
    }
    return { device: device.id, file: stored, activated: activate };
  }


  /** Activate a stored project, or Reload the running one — a job that
   *  narrates the RTAC's own log. */
  async command(payload) {
    const device = await this.#device(payload?.device);
    const command = payload?.command === 'Reload' ? 'Reload' : payload?.command === 'Activate' ? 'Activate' : null;
    if (!command) throw httpError(400, 'command must be Activate or Reload');
    const project = stemOf(String(payload?.file ?? '').trim());
    if (!project) throw httpError(400, 'file is required');
    const job = this.jobs.start(`${command} ${project} on ${device.id}`, async (handle) => {
      try {
        await this.#command(handle, device, this.#api(device), project, command, 0);
        return { device: device.id, project, command };
      } finally {
        this.#rescan();
      }
    }, { meta: { type: 'test-command', device: device.id, project, command } });
    return { job: job.id };
  }

  /** Issue `command` and follow its log to Complete (or its first Error). */
  async #command(handle, device, api, project, command, from, to = 1) {
    handle.log(`${command} ${project}…`);
    const id = await api.command(project, command);
    const deadline = Date.now() + this.t.commandTimeoutMs;
    let seen = 0;
    let misses = 0;
    for (;;) {
      await sleep(this.t.commandPollMs, handle.signal);
      let logs;
      try {
        logs = await api.commandLogs(project, id);
        misses = 0;
      } catch (err) {
        // The web server stalls while the logic engine restarts.
        if (++misses >= this.t.commandMisses) throw err;
        continue;
      }
      for (const entry of logs.slice(seen)) handle.log(`${entry.Type ?? '?'}: ${entry.Message ?? ''}`);
      seen = logs.length;
      handle.progress(from + (to - from) * Math.min(0.95, seen / 8));
      const error = logs.findLast((e) => String(e.Type).toLowerCase() === 'error');
      if (error) throw new Error(`${command} ${project}: ${error.Message}`);
      if (logs.some((e) => /^complete\b/i.test(String(e.Message ?? '').trim()))) break;
      if (Date.now() > deadline) throw new Error(`${command} ${project}: not complete after ${duration(this.t.commandTimeoutMs)}`);
    }
    handle.progress(to);
    await this.#mark(device, api, project);
  }

  /** Remember the fingerprint Projector left the device with. */
  async #mark(device, api, project) {
    const fingerprint = await api.fingerprint().catch(() => null);
    if (typeof fingerprint !== 'string') return;
    const marks = await this.marks.read();
    marks[device.id] = { fingerprint, project, at: new Date().toISOString() };
    await this.marks.write(marks);
  }

  /** Read: each RTAC's running project downloaded over the API and imported
   *  into the AcRTAC database (as a free name — Name_1 when Name is taken),
   *  one after another, queued like uploads. One RTAC's is then opened in the
   *  AcRTAC GUI; several are left in the database (one GUI, not ten). */
  async read(payload) {
    const list = Array.isArray(payload?.devices) ? payload.devices : [payload?.device];
    const ids = [...new Set(list.map((d) => String(d ?? '').trim()).filter(Boolean))];
    if (!ids.length) throw httpError(400, 'pick at least one RTAC');
    const devices = await Promise.all(ids.map((id) => this.#device(id)));
    const meta = {
      type: 'test-read', devices: ids,
      steps: Object.fromEntries(ids.map((id) => [id, 'queued'])), done: [], failed: [], names: {}, tries: {},
    };
    const job = this.jobs.start(ids.length === 1 ? `Read ${ids[0]}` : `Read ${ids.length} RTACs`, async (handle) => {
      const release = await this.#takeTurn(handle);
      let dir;
      try {
        dir = await mkdtemp(path.join(os.tmpdir(), 'projector-rtac-'));
      } catch (err) {
        release(); // or every later upload / Read waits forever
        throw err;
      }
      const failures = [];
      try {
        for (const [i, device] of devices.entries()) {
          const step = (p) => handle.progress((i + p) / devices.length);
          try {
            const base = this.#runningProject(device.id) ?? device.id;
            const file = path.join(dir, `${device.id.replace(/[^A-Za-z0-9_.-]/g, '_')}-${rtacFileName(base)}`);
            meta.steps[device.id] = 'downloading';
            handle.log(`${device.id}: downloading the running project…`);
            await this.#api(device).downloadActive(file, handle.signal);
            step(0.4);
            meta.steps[device.id] = 'importing';
            handle.log(`${device.id}: importing it into AcRTAC…`);
            const { name } = await this.#acrtacTry(handle, `Importing ${device.id}'s project`, {
              command: 'import_exp', file, name: stemOf(rtacFileName(base)),
            }, (n) => {
              meta.tries[device.id] = n;
            });
            meta.names[device.id] = name;
            this.catalog?.refresh?.();
            step(0.8);
            if (devices.length === 1) {
              meta.steps[device.id] = 'opening';
              handle.log(`Opening ${name} in AcRTAC…`);
              // settleOnExit: the GUI outlives the bridge holding its stdio pipes.
              await this.acrtac(OPEN_SCRIPT, { name }, { job: handle, explain: EXPLAIN, settleOnExit: true });
            } else {
              handle.log(`${device.id}: ✓ ${name}`);
            }
            meta.steps[device.id] = 'done';
            meta.done.push(device.id);
          } catch (err) {
            if (handle.signal.aborted) throw err;
            meta.steps[device.id] = 'failed';
            meta.failed.push(device.id);
            failures.push(`${device.id}: ${message(err)}`);
            handle.log(`${device.id}: ✗ ${message(err)}`);
          }
          step(1);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
        release();
      }
      if (failures.length) throw new Error(failures.join('; '));
      return devices.length === 1 ? { device: ids[0], name: meta.names[ids[0]] } : { devices: ids, names: meta.names };
    }, { meta });
    return { job: job.id };
  }


  // --- firmware ------------------------------------------------------------------

  /** Where the firmware library is (setting firmwareReleasesDir). */
  async #releasesDir() {
    const set = String((await this.testNetwork.settings?.get?.())?.firmwareReleasesDir ?? '').trim();
    return set || DEFAULT_RELEASES_DIR;
  }

  /** Every .upg in the firmware library, newest first; `error` when the
   *  folder can't be read (no drive here), with an empty list. */
  async releases() {
    const root = await this.#releasesDir();
    try {
      const list = await listReleases(root);
      return { root, releases: list.map(({ file, ...r }) => r), error: null };
    } catch (err) {
      return { root, releases: [], error: err?.code === 'ENOENT' ? `${root} not found` : message(err) };
    }
  }

  /** Each device's file for a library release label (R156-V1): the newest
   *  build of it for that device's model, from the FID it reports now. */
  async #releaseSources(devices, label) {
    const root = await this.#releasesDir();
    const library = await listReleases(root).catch((err) => {
      throw httpError(400, err?.code === 'ENOENT' ? `${root} not found` : message(err));
    });
    const sources = new Map();
    const missing = [];
    await Promise.all(devices.map(async (device) => {
      const fid = parseFirmware(fidOf(await this.#api(device).id().catch(() => null)));
      const pick = fid && pickRelease(library, label, fid.model);
      if (pick) sources.set(device.id, { file: pick.file, name: pick.name });
      else missing.push(fid ? `${device.id} (${fid.model})` : `${device.id} (firmware unknown)`);
    }));
    if (missing.length) throw httpError(400, `no ${label} in ${root} for ${missing.join(', ')}`);
    return sources;
  }

  /** Stage and upgrade one .upg on each of `devices`, one after another — one
   *  job. Each is followed until it answers with a different FID; one that
   *  fails is reported and the next goes on. */
  async firmware(payload, upload = null) {
    const ids = [...new Set((Array.isArray(payload?.devices) ? payload.devices : String(payload?.devices ?? '').split(','))
      .map((d) => String(d).trim()).filter(Boolean))];
    let source;
    let devices;
    // A library release gives each device its own model's file; a dropped
    // or tree .upg goes to them all.
    let perDevice = null;
    const release = String(payload?.release ?? '').trim();
    try {
      if (!ids.length) throw httpError(400, 'pick at least one RTAC');
      devices = await Promise.all(ids.map((id) => this.#device(id)));
      if (release && !upload) {
        perDevice = await this.#releaseSources(devices, release);
        source = { name: release };
      } else {
        source = upload
          ? { file: upload.path, name: upload.originalname, temp: true }
          : await this.#treeFile(payload?.source);
        if (!/(\.upg|^[^.]+)$/i.test(source.name)) throw httpError(400, `${source.name} is not an .upg`);
      }
    } catch (err) {
      if (upload) await rm(upload.path, { force: true });
      throw err;
    }
    const meta = { type: 'test-firmware', devices: ids, file: source.name, current: null, done: [], failed: [] };
    const label = ids.length === 1 ? `Firmware ${source.name} → ${ids[0]}` : `Firmware ${source.name} → ${ids.length} RTACs`;
    const job = this.jobs.start(label, async (handle) => {
      const failures = [];
      try {
        for (const [i, device] of devices.entries()) {
          meta.current = device.id;
          const step = (p) => handle.progress((i + p) / devices.length);
          try {
            const fid = await this.#upgradeOne(handle, device, perDevice?.get(device.id) ?? source, step);
            meta.done.push(device.id);
            handle.log(`${device.id}: ✓ ${fid}`);
          } catch (err) {
            if (handle.signal.aborted) throw err;
            meta.failed.push(device.id);
            failures.push(`${device.id}: ${message(err)}`);
            handle.log(`${device.id}: ✗ ${message(err)}`);
          }
        }
      } finally {
        meta.current = null;
        if (source.temp) await rm(source.file, { force: true });
        this.#rescan();
      }
      if (failures.length) throw new Error(failures.join('; '));
      return { devices: ids, file: source.name };
    }, { meta });
    return { job: job.id };
  }

  // --- reboot --------------------------------------------------------------------

  /** Reboot `devices` (RTAC identifiers) at once — one job. Each is asked
   *  through its web page (py/test_network.py `reboot`; the API has none),
   *  then followed over the API: gone, then answering again. An RTAC that
   *  answers with an HTTP error (a login the API refuses) is still up. */
  async reboot(payload) {
    const ids = [...new Set((Array.isArray(payload?.devices) ? payload.devices : String(payload?.devices ?? '').split(','))
      .map((d) => String(d).trim()).filter(Boolean))];
    if (!ids.length) throw httpError(400, 'pick at least one RTAC');
    const devices = await Promise.all(ids.map((id) => this.#device(id)));
    const meta = { type: 'test-reboot', devices: ids, down: [], done: [], failed: [] };
    const label = ids.length === 1 ? `Reboot ${ids[0]}` : `Reboot ${ids.length} RTACs`;
    const job = this.jobs.start(label, async (handle) => {
      let finished = 0;
      const results = await Promise.allSettled(devices.map(async (device) => {
        try {
          await this.#rebootOne(handle, device, () => meta.down.push(device.id));
          meta.done.push(device.id);
          handle.log(`${device.id}: ✓ back`);
        } catch (err) {
          if (!handle.signal.aborted) {
            meta.failed.push(device.id);
            handle.log(`${device.id}: ✗ ${message(err)}`);
          }
          throw err;
        } finally {
          handle.progress(++finished / devices.length);
        }
      }));
      this.#rescan();
      const failures = results.flatMap((r, i) => (r.status === 'rejected' ? [`${ids[i]}: ${message(r.reason)}`] : []));
      if (failures.length) throw new Error(failures.join('; '));
      return { devices: ids };
    }, { meta });
    return { job: job.id };
  }

  async #rebootOne(handle, device, wentDown) {
    handle.log(`${device.id}: rebooting…`);
    await this.testNetwork.bridge({ command: 'reboot', networkIp: device.networkIp, user: device.user, password: device.password });
    this.#forget(device);
    const started = Date.now();
    let gone = false;
    for (;;) {
      await sleep(this.t.rebootPollMs, handle.signal);
      let up;
      try {
        await this.#api(device).id();
        up = true;
      } catch (err) {
        up = Boolean(err?.status);
        this.#forget(device);
      }
      if (!up && !gone) {
        gone = true;
        wentDown();
        handle.log(`${device.id}: restarting…`);
      }
      if (up && gone) return;
      const waited = Date.now() - started;
      if (!gone && waited > this.t.rebootGoneMs) throw new Error('never went down — the reboot did not take');
      if (waited > this.t.rebootTimeoutMs) throw new Error(`not back after ${duration(this.t.rebootTimeoutMs)}`);
    }
  }

  async #upgradeOne(handle, device, source, step) {
    let api = this.#api(device);
    const before = fidOf(await api.id());
    handle.log(`${device.id}: ${before ?? 'firmware unknown'} — staging ${source.name}…`);
    await api.stageFirmware(source.file, source.name, (p) => step(p * 0.4), handle.signal);
    // Cancelled while staging: the staged file never gets the Upgrade.
    if (handle.signal.aborted) throw new Error('Aborted');
    handle.log(`${device.id}: staged; upgrading…`);
    await api.upgradeFirmware();
    step(0.45);
    this.#forget(device);
    const started = Date.now();
    let wentAway = false;
    await sleep(this.t.upgradeSettleMs, handle.signal);
    for (;;) {
      api = this.#api(device);
      try {
        const after = fidOf(await api.id());
        if (after && after !== before) {
          await this.#mark(device, api, this.#runningProject(device.id)).catch(() => {});
          step(1);
          return after;
        }
        if (wentAway) throw new Error(`back up still on ${after ?? 'an unknown firmware'}`);
        if (Date.now() - started > this.t.upgradeNoRestartMs) throw new Error(`never restarted; still on ${after}`);
      } catch (err) {
        if (/^(back up|never restarted)/.test(message(err))) throw err;
        if (!wentAway) handle.log(`${device.id}: restarting…`);
        wentAway = true;
        this.#forget(device);
      }
      if (Date.now() - started > this.t.upgradeTimeoutMs) {
        throw new Error(`not back after ${duration(this.t.upgradeTimeoutMs)}`);
      }
      step(0.45 + 0.5 * Math.min(1, (Date.now() - started) / (15 * 60_000)));
      await sleep(this.t.upgradePollMs, handle.signal);
    }
  }
}

export { RtacService, rtacFileName };
