// The test network — the bench of RTACs (and anything else) plugged into the
// SEL-2730M, read as it stands: which switch port sits on which VLAN, which
// bench device is on that port, its Eth_02 address and the project it runs.
// Over the devices' web interfaces (py/test_network.py, which needs no
// selacrtac) — the RTAC API has no read of an interface's address or the
// running project's name. Writes: moving switch ports onto a VLAN (the
// page's drag and drop, one or several cards at once), adding / renaming /
// deleting a VLAN, and setting an RTAC's port addresses. Projects go to and
// from an RTAC only over its JSON API (services/rtac.js), never selacrtac.
//
// The bench itself — which identifier ("3555-1") is at which network IP on
// which switch port — is a table kept in <dataDir>/test-network/devices.json,
// the one place an address or port is written down. (It was the old RTAC
// VLAN Deploy tool's table; its file is carried over on first read.)
//
// Machine-global like hours and todos, so it lives at the top of the data
// directory and the window hears a `test-network` event after every scan.

import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

import { writeAcrtacConnections } from '../lib/acrtacConnections.js';
import { httpError } from '../lib/http.js';
import { JsonFile } from '../lib/jsonFile.js';
import { runStdinBridge } from '../lib/acrtac/pythonClient.js';

const SCAN_SCRIPT = 'test_network.py';
// Each device is one web login with a 20 s socket timeout; a dead network
// should come back as errors, not hang the page.
const SCAN_TIMEOUT_MS = 2 * 60 * 1000;
const KINDS = ['rtac', 'relay', 'pc', 'other'];
// The one port an RTAC card shows under its network IP (settings key
// `testNetworkCardPort`; unset or '' shows none, and a scan reads no port).
const CARD_PORT = /^Eth_[A-Za-z0-9]{1,4}$/;
const DEFAULT_SWITCH_IP = '10.42.44.12';
const VLAN_OPS = ['add', 'rename', 'delete'];
const DEFAULT_VLAN = 1;
const VLAN_NAME_MAX = 128;

const EXPLAIN = {
  python: 'Python was not found on PATH — install Python to read the test network.',
};

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function filled(value, label) {
  const text = String(value ?? '').trim();
  if (!text) throw httpError(400, `${label} is required`);
  return text;
}

/** The bench table, cleaned: every row an identifier and a kind, and
 *  optionally a switch (by IP; blank = on no switch) with its port there —
 *  a row from before switches existed (no switch field) is on the first. RTACs
 *  and relays also need an IPv4 network address. Relays may carry a Telnet
 *  port (23) and a level 1 password (blank = factory OTTER); RTACs a web
 *  login user and password (blank = factory SEL / SEL). No identifier
 *  or address repeated, and no two rows on one switch port. */
function validateDevices(rows, switchIps = [DEFAULT_SWITCH_IP]) {
  if (!Array.isArray(rows)) throw httpError(400, 'devices must be an array');
  const devices = rows.map((row, i) => {
    const id = filled(row?.id, `row ${i + 1} identifier`);
    const kind = KINDS.includes(row?.kind) ? row.kind : 'rtac';
    const networkIp = String(row?.networkIp ?? '').trim();
    if (kind !== 'other' && !networkIp) throw httpError(400, `${id} network IP is required`);
    if (networkIp && !IPV4.test(networkIp)) throw httpError(400, `${id} network IP: "${networkIp}" is not an IPv4 address`);
    const sw = row?.switch === undefined ? (switchIps[0] ?? '') : String(row.switch ?? '').trim();
    if (sw && !switchIps.includes(sw)) throw httpError(400, `${id}: no switch at ${sw}`);
    let port = '';
    if (sw) {
      port = filled(row?.port, `${id} switch port`);
      if (!/^\d+$/.test(port) || +port < 1 || +port > 999) {
        throw httpError(400, `${id} switch port must be a whole number 1-999`);
      }
      port = String(+port);
    }
    const device = { id, kind, networkIp, port, switch: sw };
    if (kind === 'rtac') {
      // The RTAC's web + API login; blank = factory SEL / SEL.
      const user = String(row?.user ?? '').trim();
      if (user) device.user = user;
      const password = String(row?.password ?? '').trim();
      if (password) device.password = password;
    }
    if (kind === 'pc') {
      // Filled into Remote Desktop's login; the password stays with Windows.
      const user = String(row?.user ?? '').trim();
      if (user) device.user = user;
    }
    if (kind === 'relay') {
      const telnet = String(row?.telnetPort ?? '').trim();
      if (telnet && (!/^\d+$/.test(telnet) || +telnet < 1 || +telnet > 65535)) {
        throw httpError(400, `${id} Telnet port must be 1-65535`);
      }
      if (telnet && +telnet !== 23) device.telnetPort = +telnet;
      const password = String(row?.password ?? '').trim();
      if (password) device.password = password;
    }
    return device;
  });
  for (const [key, label] of [['id', 'identifier'], ['networkIp', 'network IP']]) {
    const seen = new Set();
    for (const d of devices) {
      if (!d[key]) continue;
      if (seen.has(d[key])) throw httpError(400, `two devices share the ${label} ${d[key]}`);
      seen.add(d[key]);
    }
  }
  const ports = new Set();
  for (const d of devices.filter((x) => x.switch)) {
    const at = `${d.switch}|${d.port}`;
    if (ports.has(at)) throw httpError(400, `two devices share the switch port ${d.port}${switchIps.length > 1 ? ` on ${d.switch}` : ''}`);
    ports.add(at);
  }
  return devices;
}

/** The switch list, cleaned: a name and an IPv4 address each, none
 *  repeated. It may be empty — a bench with no managed switch. */
function validateSwitches(rows) {
  if (!Array.isArray(rows)) throw httpError(400, 'switches must be an array');
  const out = rows.map((row, i) => {
    const ip = filled(row?.ip, `switch ${i + 1} IP`);
    if (!IPV4.test(ip)) throw httpError(400, `switch ${i + 1}: "${ip}" is not an IPv4 address`);
    const name = String(row?.name ?? '').trim() || ip;
    const sw = { name, ip };
    // Its web login; blank = factory SEL / SEL.
    const user = String(row?.user ?? '').trim();
    if (user) sw.user = user;
    const password = String(row?.password ?? '').trim();
    if (password) sw.password = password;
    return sw;
  });
  for (const key of ['ip', 'name']) {
    const seen = new Set();
    for (const s of out) {
      if (seen.has(s[key])) throw httpError(400, `two switches share the ${key === 'ip' ? 'IP' : 'name'} ${s[key]}`);
      seen.add(s[key]);
    }
  }
  return out;
}

/** A bench RTAC's web login for a bridge request (absent = factory). */
const login = (device) => ({ user: device.user, password: device.password });

class TestNetworkService {
  #scanning = null;
  #last = null;
  // Switch writes are read-modify-write of its VLAN table: one at a time.
  #switchWrites = Promise.resolve();

  constructor({ dataDir, events = null, bridge = null, connectionsDir, settings = null }) {
    // Relays are read over Telnet by the relay service, and RTAC firmware
    // over their JSON API by the RTAC service — each set once both exist.
    this.relays = null;
    this.rtacs = null;
    this.settings = settings;
    this.switchStore = new JsonFile(path.join(dataDir, 'test-network', 'switches.json'), {
      label: 'the switch list',
      empty: () => null,
      clean: (raw) => (Array.isArray(raw) ? raw : null),
    });
    // AcRTAC's Connections directory (tests point it elsewhere).
    this.connectionsDir = connectionsDir;
    this.events = events;
    this.legacy = path.join(dataDir, 'tools', 'vlan-deploy', 'devices.json');
    this.store = new JsonFile(path.join(dataDir, 'test-network', 'devices.json'), {
      label: 'the bench device table',
      empty: () => [],
      clean: (raw) => (Array.isArray(raw) ? raw.map((d) => ({ kind: 'rtac', ...d })) : []),
    });
    // The web-page bridge (scan, switch writes, port addresses, reboot) —
    // tests and the draft's demo mode swap it for a function.
    this.bridge = bridge ?? ((request) => runStdinBridge(SCAN_SCRIPT, request, {
      explain: EXPLAIN, timeoutMs: SCAN_TIMEOUT_MS, acrtac: false,
    }));
  }

  /** Carry the old VLAN Deploy table over the first time, if there is one. */
  async init() {
    await mkdir(path.dirname(this.store.file), { recursive: true });
    await copyFile(this.legacy, this.store.file, 1 /* COPYFILE_EXCL */).catch(() => {});
  }

  /** The bench table; a row from before switches were listed (no switch
   *  field) is on the first switch. */
  async devices() {
    const [rows, switches] = await Promise.all([this.store.read(), this.switches()]);
    return rows.map((d) => (d.switch === undefined ? { ...d, switch: switches[0]?.ip ?? '' } : d));
  }

  /** Whole-table replace. */
  async saveDevices(rows) {
    const ips = (await this.switches()).map((s) => s.ip);
    return this.store.write(validateDevices(rows, ips));
  }

  /** The switches, as tabs: [{name, ip}]. Before any were saved, the one
   *  switch the pane used to remember (its setting), or the bench default. */
  async switches() {
    const saved = await this.switchStore.read();
    if (saved) return saved;
    const remembered = String((await this.settings?.get?.())?.testNetwork?.switchIp ?? '').trim();
    return [{ name: 'Switch', ip: IPV4.test(remembered) ? remembered : DEFAULT_SWITCH_IP }];
  }

  /** Whole-list replace. `moved` ({from: to} IPs) is a switch whose address
   *  changed: its devices follow it. Devices on a switch that is gone are
   *  left on no switch (their port cleared). */
  async saveSwitches(rows, moved = {}) {
    const switches = validateSwitches(rows);
    const before = await this.devices();
    await this.switchStore.write(switches);
    const ips = switches.map((s) => s.ip);
    const devices = before.map((d) => {
      if (!d.switch) return d;
      const to = typeof moved?.[d.switch] === 'string' && ips.includes(moved[d.switch]) ? moved[d.switch] : d.switch;
      return ips.includes(to) ? { ...d, switch: to } : { ...d, switch: '', port: '' };
    });
    await this.store.write(devices);
    this.events?.publish('test-network', {});
    return switches;
  }

  /** The ports a scan reads for the cards: the one in the settings, or none. */
  async cardPorts() {
    const port = String((await this.settings?.get?.())?.testNetworkCardPort ?? '');
    return CARD_PORT.test(port) ? [port] : [];
  }

  /** The web login of the switch at `ip` ({} = factory). */
  async #switchLogin(ip) {
    const sw = (await this.switches()).find((s) => s.ip === ip);
    return { user: sw?.user, password: sw?.password };
  }

  async #switchIp(raw) {
    const ip = filled(raw, 'Switch IP');
    const switches = await this.switches();
    if (!switches.some((s) => s.ip === ip)) throw httpError(400, `no switch at ${ip}`);
    return ip;
  }

  /** Put the bench RTACs into AcRTAC's SEL3530.csv connection list. */
  async writeAcrtacConnections() {
    const rtacs = (await this.devices()).filter((d) => d.kind === 'rtac' && d.networkIp);
    if (!rtacs.length) throw httpError(400, 'the bench has no RTACs with a network IP');
    return writeAcrtacConnections(rtacs, this.connectionsDir);
  }

  /** The last scan (null before the first), and whether one is running. */
  state() {
    return { scan: this.#last, scanning: this.#scanning !== null };
  }

  /** Read the network now: every switch's VLANs, every RTAC's Eth_02 and
   *  project, every relay's ID. Concurrent calls share one scan. */
  scan() {
    this.#scanning ??= (async () => {
      try {
        const [devices, switches, cardPorts] = await Promise.all([this.devices(), this.switches(), this.cardPorts()]);
        const relays = devices.filter((d) => d.kind === 'relay' && d.networkIp);
        const rtacs = devices.filter((d) => d.kind === 'rtac' && d.networkIp);
        const pcs = devices.filter((d) => d.kind === 'pc' && d.networkIp);
        const [result, relayRows, fids, pcRows] = await Promise.all([
          this.bridge({ switches: switches.map(({ ip, user, password }) => ({ ip, user, password })), devices, cardPorts }),
          Promise.all(relays.map((d) => this.relays?.scanRow(d)
            ?? { id: d.id, kind: 'relay', model: null, fid: null, error: 'relays are not available' })),
          Promise.all(rtacs.map(async (d) => [d.id, (await this.rtacs?.scanFid(d)) ?? null])),
          Promise.all(pcs.map((d) => this.pcs?.scanRow(d) ?? { id: d.id, kind: 'pc', error: null })),
        ]);
        const fidOf = new Map(fids);
        const read = new Map((result.switches ?? []).map((s) => [s.ip, s]));
        // The table rides along: the snapshot is what was true together.
        this.#last = {
          bench: devices,
          switches: switches.map((s) => ({ ...(read.get(s.ip) ?? { ip: s.ip, ports: [], vlans: [], error: 'not read' }), name: s.name })),
          devices: [...(result.devices ?? []).map((d) => ({ kind: 'rtac', fid: fidOf.get(d.id) ?? null, ...d })), ...relayRows, ...pcRows],
          at: new Date().toISOString(),
        };
        this.events?.publish('test-network', {});
        return this.#last;
      } finally {
        this.#scanning = null;
      }
    })();
    return this.#scanning;
  }

  /** Put bench `devices` (identifiers) on VLAN `vid`: their switch ports
   *  become untagged members there, off whatever VLAN had them, in one
   *  switch save. Devices are looked up in the last scan's bench — the cards
   *  that were dragged — or, when the backend has restarted since, in the
   *  table. Moves run one at a time. Resolves to the snapshot with the
   *  switch's VLANs as re-read. */
  move(payload) {
    // Checked inside the queue, so writes go to the switch in call order.
    return this.#switchWrite(() => this.#moveRequest(payload));
  }

  async #moveRequest(payload) {
    const ip = await this.#switchIp(payload?.switchIp);
    const ids = Array.isArray(payload?.devices) ? payload.devices.map((d) => String(d).trim()).filter(Boolean) : [];
    if (!ids.length) throw httpError(400, 'pick at least one device to move');
    const vid = Number(payload?.vid);
    if (!Number.isInteger(vid) || vid < 1 || vid > 4094) throw httpError(400, 'VLAN must be 1-4094');
    const bench = this.#last?.bench ?? await this.devices();
    const ports = ids.map((id) => {
      const device = bench.find((d) => d.id === id);
      if (!device) throw httpError(400, `${id} is not on the test network`);
      if (device.switch !== ip || !device.port) {
        throw httpError(400, device.switch ? `${id} is on the switch at ${device.switch}` : `${id} is on no switch port`);
      }
      return Number(device.port);
    });
    return { command: 'move', switchIp: ip, ports, vid, ...(await this.#switchLogin(ip)) };
  }

  /** Add VLAN `vid` (no ports), rename it, or delete it (the switch puts its
   *  ports back on VLAN 1) — `op` is add | rename | delete. Queued with the
   *  moves. Resolves to the snapshot with the switch's VLANs as re-read. */
  editVlan(payload) {
    return this.#switchWrite(() => this.#vlanRequest(payload));
  }

  async #vlanRequest(payload) {
    const ip = await this.#switchIp(payload?.switchIp);
    const op = payload?.op;
    if (!VLAN_OPS.includes(op)) throw httpError(400, `op must be one of ${VLAN_OPS.join(', ')}`);
    const vid = Number(payload?.vid);
    if (!Number.isInteger(vid) || vid < 1 || vid > 4094) throw httpError(400, 'VLAN must be 1-4094');
    if (op === 'delete' && vid === DEFAULT_VLAN) throw httpError(400, `VLAN ${DEFAULT_VLAN} can't be deleted`);
    const request = { command: 'vlan', switchIp: ip, op, vid, ...(await this.#switchLogin(ip)) };
    if (op !== 'delete') {
      const name = filled(payload?.name, 'VLAN name');
      if (name.length > VLAN_NAME_MAX) throw httpError(400, `VLAN names are at most ${VLAN_NAME_MAX} characters`);
      request.name = name;
    }
    return request;
  }

  /** One switch write through the bridge, after any before it (`prepare`
   *  checks the call and builds the request, in turn); the VLAN table it
   *  hands back replaces the cached scan's. */
  #switchWrite(prepare) {
    const run = this.#switchWrites.then(async () => {
      const request = await prepare();
      const { vlans, ...result } = await this.bridge(request);
      if (this.#last) {
        this.#last = {
          ...this.#last,
          switches: this.#last.switches.map((s) => (s.ip === request.switchIp ? { ...s, vlans } : s)),
        };
      }
      this.events?.publish('test-network', {});
      return { ...result, scan: this.#last };
    });
    this.#switchWrites = run.catch(() => {});
    return run;
  }

  /** Set bench RTAC `device`'s Eth_02 to `ip` (always /24, gateway .1),
   *  over its web interface at its network IP. Resolves to the snapshot with
   *  that device's address as re-read. */
  async setEth02(payload) {
    const id = filled(payload?.device, 'device');
    const ip = filled(payload?.ip, 'Eth_02 IP').replace(/\/24$/, '');
    if (!IPV4.test(ip)) throw httpError(400, `Eth_02 IP: "${ip}" is not an IPv4 address`);
    const bench = this.#last?.bench ?? await this.devices();
    const device = bench.find((d) => d.id === id);
    if (!device) throw httpError(400, `${id} is not on the test network`);
    if (device.kind !== 'rtac') throw httpError(400, `${id} is not an RTAC`);
    const result = await this.bridge({ command: 'eth02', networkIp: device.networkIp, ip, ...login(device) });
    if (this.#last) {
      this.#last = {
        ...this.#last,
        devices: this.#last.devices.map((d) => (d.id === id
          ? { ...d, eth02: result.after, gateway: result.gateway, error: null,
            addresses: { ...d.addresses, Eth_02: { ip: result.after, gateway: result.gateway || null } } }
          : d)),
      };
    }
    this.events?.publish('test-network', {});
    return { ...result, scan: this.#last };
  }

  /** Every Ethernet port on bench RTAC `device` with its address, from its
   *  settings pages; `reachedAt` is the network IP (that port stays as is). */
  async interfaces(rawId) {
    const device = await this.#rtac(rawId);
    const { interfaces } = await this.bridge({ command: 'interfaces', networkIp: device.networkIp, ...login(device) });
    return { device: device.id, reachedAt: device.networkIp, interfaces };
  }

  /** Set port `name` on bench RTAC `device` to `ip` ('A.B.C.D/prefix') with
   *  `gateway` ('' for none). Eth_02 also updates the cached scan. */
  async setIp(payload) {
    const device = await this.#rtac(payload?.device);
    const name = filled(payload?.name, 'port');
    const ip = filled(payload?.ip, 'address');
    const gateway = String(payload?.gateway ?? '').trim();
    if (gateway && !IPV4.test(gateway)) throw httpError(400, `gateway: "${gateway}" is not an IPv4 address`);
    const result = await this.bridge({ command: 'ip', networkIp: device.networkIp, name, ip, gateway, ...login(device) });
    if (this.#last) {
      this.#last = {
        ...this.#last,
        devices: this.#last.devices.map((d) => (d.id !== device.id ? d : {
          ...d,
          ...(name === 'Eth_02' ? { eth02: result.after, gateway: result.gateway || null } : {}),
          addresses: { ...d.addresses, [name]: { ip: result.after, gateway: result.gateway || null } },
          error: null,
        })),
      };
      this.events?.publish('test-network', {});
    }
    return { ...result, scan: this.#last };
  }

  async #rtac(rawId) {
    const id = filled(rawId, 'device');
    const device = (await this.devices()).find((d) => d.id === id);
    if (!device) throw httpError(400, `${id} is not in the bench device table`);
    if (device.kind !== 'rtac') throw httpError(400, `${id} is not an RTAC`);
    return device;
  }
}

export { TestNetworkService, validateDevices, validateSwitches };
