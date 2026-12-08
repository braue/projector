// One bench relay, over its Telnet ASCII port (lib/selAscii.js) — what the
// Test pane's relay panel shows, by bench identifier, all at access level 1:
//
//   identify    ID, parsed (FID, part number, serial, ...) — also what a
//               scan shows on the relay's card
//   overview    ID + STA (self-tests)
//   read        one of MET, TAR, HIS, SER, STA as the relay prints it
//   command     a line typed into the panel's command line: any command,
//               2AC / BAC included, or the answer to the relay's question
//   event       CEV n saved into a tool run, as a row that drags onto a
//               tree folder (a job)
//   settings    one settings class (SHO, SHO G, SHO 1, SHO P 5, ...) parsed
//               into {section, key, value} rows
//   summary     what the panel and card want out of the settings — relay
//               and terminal IDs, active group, CT/PT ratios, each Ethernet
//               port's address — read from GRO, SHO and SHO P n, and kept in
//               <dataDir>/test-network/relay-settings.json by bench id
//
// The level 1 password is the bench row's, or SEL's factory OTTER. Higher
// levels' passwords are typed into the command line when the relay asks.

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { httpError } from '../lib/http.js';
import { JsonFile } from '../lib/jsonFile.js';
import { SelAscii, modelOf, parseId, parseSettings } from '../lib/selAscii.js';

const TOOL = 'test-network';
const READS = { met: 'MET', tar: 'TAR', his: 'HIS', ser: 'SER', sta: 'STA' };
const COMMAND_MAX = 80;
const EVENT_TIMEOUT_MS = 120_000;
const SETTINGS_TIMEOUT_MS = 60_000;
// Settings classes the panel offers: '' is the active group.
const CLASS = /^(|G|[1-6]|P[1-5F]|L[1-6]|R|F)$/;
const PORTS = ['1', '2', '3', '4', '5', 'F'];
const RATIOS = ['CTR', 'CTRN', 'CTRP', 'PTR', 'PTRS', 'PTRN'];

/** "P5" → "SHO P 5", "1" → "SHO 1", "" → "SHO". */
const shoCommand = (cls) => `SHO${cls ? ` ${cls.split('').join(' ')}` : ''}`;
const refused = (text) => /^\s*(invalid|command not found|access denied)/i.test(text);

class RelayService {
  #sessions = new Map();

  constructor({ dataDir = null, testNetwork, jobs = null, workspace = null, client = null }) {
    this.testNetwork = testNetwork;
    this.summaries = dataDir ? new JsonFile(path.join(dataDir, 'test-network', 'relay-settings.json'), {
      label: 'the relay settings summaries',
      empty: () => ({}),
      clean: (raw) => (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}),
    }) : null;
    this.jobs = jobs;
    this.workspace = workspace;
    this.makeClient = client ?? ((device) => new SelAscii(device.networkIp, {
      port: Number(device.telnetPort) || 23,
      password: device.password || undefined,
    }));
  }

  async #device(rawId) {
    const id = String(rawId ?? '').trim();
    if (!id) throw httpError(400, 'device is required');
    const device = (await this.testNetwork.devices()).find((d) => d.id === id);
    if (!device) throw httpError(404, `${id} is not in the bench device table`);
    if (device.kind !== 'relay' || !device.networkIp) throw httpError(400, `${id} is not a relay`);
    return device;
  }

  /** The device's session; a changed address, port or password makes a new one. */
  #session(device) {
    const key = `${device.networkIp}:${Number(device.telnetPort) || 23}:${device.password ?? ''}`;
    let entry = this.#sessions.get(device.id);
    if (entry?.key !== key) {
      entry?.client.close?.();
      entry = { key, client: this.makeClient(device) };
      this.#sessions.set(device.id, entry);
    }
    return entry.client;
  }

  static async #relay(work) {
    try {
      return await work();
    } catch (err) {
      if (err?.status) throw err;
      throw httpError(502, err?.message ?? String(err));
    }
  }

  /** {model, fid, partNumber, serial, fields} — for scans and Overview. */
  async identifyDevice(device) {
    const fields = parseId(await this.#session(device).command('ID'));
    return {
      model: modelOf(fields.FID),
      fid: fields.FID ?? null,
      partNumber: fields.PARTNO ?? null,
      serial: fields.SERIALNO ?? null,
      deviceId: fields.DEVID ?? fields.RID ?? null,
      fields,
    };
  }

  /** A scan's row for one relay; a failure is the row's error. The last
   *  settings summary rides along (it is not re-read on a scan). */
  async scanRow(device) {
    const summary = (await this.summaries?.read())?.[device.id] ?? null;
    try {
      const id = await this.identifyDevice(device);
      return {
        id: device.id, kind: 'relay', model: id.model, fid: id.fid, deviceId: id.deviceId, error: null,
        settings: summary,
      };
    } catch (err) {
      return { id: device.id, kind: 'relay', model: null, fid: null, deviceId: null, error: err?.message ?? String(err) };
    }
  }

  async overview(rawId) {
    const device = await this.#device(rawId);
    return RelayService.#relay(async () => {
      const id = await this.identifyDevice(device);
      const status = await this.#session(device).command('STA');
      return { device: device.id, ...id, status };
    });
  }

  async read(rawId, what) {
    const command = READS[String(what ?? '').toLowerCase()];
    if (!command) throw httpError(400, `read one of ${Object.keys(READS).join(', ')}`);
    const device = await this.#device(rawId);
    const text = await RelayService.#relay(() => this.#session(device).command(command));
    return { device: device.id, command, text, at: new Date().toISOString() };
  }

  /** `answer`: the line answers the relay's open question (the panel says
   *  so, so a stale panel can't send a command as a password, or back). */
  async command(rawId, raw, answer = false) {
    const command = String(raw ?? '').replace(/[\r\n]/g, '').trim();
    if (command.length > COMMAND_MAX) throw httpError(400, 'that command is too long');
    // A blank line answers a question (SET keeps the value shown).
    if (!command && !answer) throw httpError(400, 'type a command');
    const device = await this.#device(rawId);
    const client = this.#session(device);
    const reply = await RelayService.#relay(() => client.type(command, { answer: Boolean(answer) }));
    return { device: device.id, command, ...reply };
  }

  /** One settings class as rows. `cls`: '' (the active group), G, 1-6,
   *  P1-P5 / PF, L1-L6, R, F. */
  async settings(rawId, rawClass) {
    const cls = String(rawClass ?? '').toUpperCase().replace(/\s+/g, '');
    if (!CLASS.test(cls)) throw httpError(400, `no settings class ${rawClass}`);
    const device = await this.#device(rawId);
    const command = shoCommand(cls);
    const text = await RelayService.#relay(() => this.#session(device).command(command, { timeoutMs: SETTINGS_TIMEOUT_MS }));
    if (refused(text)) throw httpError(404, `${device.id}: ${text.trim().split('\n')[0]}`);
    return { device: device.id, class: cls, command, settings: parseSettings(text), text, at: new Date().toISOString() };
  }

  /** Read the settings the panel and card summarize, and keep them. */
  async summary(rawId) {
    const device = await this.#device(rawId);
    const run = (command) => this.#session(device).command(command, { timeoutMs: SETTINGS_TIMEOUT_MS });
    const summary = await RelayService.#relay(async () => {
      const gro = await run('GRO').catch(() => '');
      const group = /group\D{0,12}(\d)/i.exec(gro)?.[1] ?? null;
      const active = parseSettings(await run('SHO'));
      const pick = (rows, key) => rows.find((r) => r.key === key)?.value ?? null;
      const ports = [];
      for (const port of PORTS) {
        const text = await run(`SHO P ${port}`).catch(() => '');
        if (!text || refused(text)) continue;
        const rows = parseSettings(text);
        const ip = pick(rows, 'IPADDR') ?? pick(rows, 'IPADDR1');
        if (!ip) continue;
        ports.push({
          port,
          ip,
          subnet: pick(rows, 'SUBNETM'),
          gateway: pick(rows, 'DEFRTR') ?? pick(rows, 'GATEWAY'),
          protocol: pick(rows, 'PROTO') ?? pick(rows, 'EPORT'),
        });
      }
      return {
        rid: pick(active, 'RID') ?? pick(active, 'DEVID'),
        tid: pick(active, 'TID'),
        group,
        ratios: Object.fromEntries(RATIOS.flatMap((k) => (pick(active, k) ? [[k, pick(active, k)]] : []))),
        ports,
        at: new Date().toISOString(),
      };
    });
    if (this.summaries) {
      await this.summaries.update((all) => ({ ...all, [device.id]: summary }));
    }
    return { device: device.id, ...summary };
  }

  /** The last summary read, or null. */
  async savedSummary(rawId) {
    const device = await this.#device(rawId);
    return (await this.summaries?.read())?.[device.id] ?? null;
  }

  /** Save event `n`'s compressed report (CEV n) as a tool output. */
  async event(payload) {
    const device = await this.#device(payload?.device);
    const n = Number(payload?.event);
    if (!Number.isInteger(n) || n < 1 || n > 9999) throw httpError(400, 'event must be a whole number');
    if (!this.jobs || !this.workspace) throw httpError(400, 'no job registry');
    const name = `${device.id.replace(/[^A-Za-z0-9_.-]/g, '_')}_event_${n}.cev`;
    const job = this.jobs.start(`Event ${n} from ${device.id}`, async (handle) => {
      handle.log(`CEV ${n} from ${device.id}…`);
      const text = await this.#session(device).command(`CEV ${n}`, { timeoutMs: EVENT_TIMEOUT_MS });
      if (!text.trim() || /invalid|no event/i.test(text.slice(0, 200))) throw new Error(`${device.id}: ${text.split('\n')[0] || 'no report'}`);
      const { runId, dir } = await this.workspace.createRun(TOOL);
      await writeFile(path.join(dir, name), `${text}\r\n`, 'latin1');
      handle.log(`✓ ${name}`);
      return { device: device.id, tool: TOOL, run: runId, path: name, name };
    }, { meta: { type: 'relay-event', device: device.id, event: n } });
    return { job: job.id };
  }

  closeAll() {
    for (const { client } of this.#sessions.values()) client.close?.();
    this.#sessions.clear();
  }
}

export { RelayService };
