// DRAFT ONLY — a canned test network (PROJECTOR_TEST_NETWORK_DEMO=1), shaped
// like py/test_network.py's output, for building the Test page away from
// the bench. Delete once the page has been run against 10.42.44.12.

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

const bench = [
  { id: '3555-1', kind: 'rtac', networkIp: '10.42.44.34', port: '3' },
  { id: '3532-3', kind: 'rtac', networkIp: '10.42.44.35', port: '4' },
  { id: '3555-2', kind: 'rtac', networkIp: '10.42.44.36', port: '5' },
  { id: '3350-1', kind: 'rtac', networkIp: '10.42.44.25', port: '7' },
  { id: '3350-2', kind: 'rtac', networkIp: '10.42.44.26', port: '8' },
  { id: '3530-1', kind: 'rtac', networkIp: '10.42.44.40', port: '11' },
  { id: '3555-3', kind: 'rtac', networkIp: '10.42.44.37', port: '12' },
  { id: 'Pi', kind: 'other', networkIp: '10.42.44.50', port: '24' },
  { id: 'Laptop', kind: 'other', networkIp: '', port: '23' },
  { id: 'HMI-1', kind: 'pc', networkIp: '10.42.44.70', port: '20', user: 'operator' },
  { id: 'ENG-PC', kind: 'pc', networkIp: '10.42.44.71', port: '21' },
];

// Bench PCs: ENG-PC is off; opening one only logs (there is no mstsc here).
const demoRdpCheck = async (ip) => (ip === '10.42.44.71' ? 'no answer on port 3389' : null);
const demoRdpLaunch = async (file) => {
  console.log(`[demo] Remote Desktop would open ${file}`);
};

const mainVlans = [
  { vid: 1, name: 'Default', untagged: [1, 2, 6, 9, 10, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], tagged: [] },
  { vid: 14, name: 'Eunice', untagged: [3, 4, 5], tagged: [24] },
  { vid: 16, name: 'Gulfport', untagged: [7, 8], tagged: [24] },
  { vid: 20, name: 'Evergreen', untagged: [11, 12], tagged: [24] },
  { vid: 30, name: 'Spare', untagged: [], tagged: [] },
];

// Each switch's VLAN table, by IP; any other switch starts as a small spare.
const switchVlans = new Map([['10.42.44.12', mainVlans]]);
function vlansOf(ip) {
  if (!switchVlans.has(ip)) {
    switchVlans.set(ip, [
      { vid: 1, name: 'Default', untagged: [3, 4, 5, 6, 7, 8], tagged: [] },
      { vid: 40, name: 'Relays', untagged: [1, 2], tagged: [] },
    ]);
  }
  return switchVlans.get(ip);
}
const portCount = (ip) => (ip === '10.42.44.12' ? 24 : 8);

const devices = [
  { id: '3555-1', eth02: '172.16.14.10/24', gateway: '172.16.14.1', project: { name: 'Eunice_35KV_DAC', state: 'running' }, error: null },
  { id: '3532-3', eth02: '172.16.14.11/24', gateway: '172.16.14.1', project: { name: 'Eunice_35KV_REM1', state: 'running' }, error: null },
  { id: '3555-2', eth02: '172.16.14.12/24', gateway: '172.16.14.1', project: { name: 'Eunice_35KV_REM2', state: 'stopped' }, error: null },
  { id: '3350-1', eth02: '172.16.16.10/24', gateway: '172.16.16.1', project: { name: 'Gulfport_DAC', state: 'running' }, error: null },
  { id: '3350-2', eth02: '172.16.16.11/24', gateway: '172.16.16.1', project: { name: 'Gulfport_SIM_Master', state: 'running' }, error: null },
  { id: '3530-1', eth02: '172.16.20.10/24', gateway: '172.16.20.1', project: { name: 'Evergreen_DAC', state: 'running' }, error: null },
  { id: '3555-3', eth02: null, gateway: null, project: null, error: 'https://10.42.44.37/: timed out' },
];

// Each RTAC's ports, as their settings pages would read.
const ports = new Map();
function portsOf(networkIp) {
  if (!ports.has(networkIp)) {
    const id = bench.find((d) => d.networkIp === networkIp)?.id;
    const eth02 = devices.find((d) => d.id === id);
    ports.set(networkIp, [
      { name: 'Eth_01', id: 0, ipv4: `${networkIp}/24`, gateway: '10.42.44.1', enabled: true },
      { name: 'Eth_02', id: 1, ipv4: eth02?.eth02 ?? null, gateway: eth02?.gateway ?? null, enabled: true },
      { name: 'Eth_F', id: 2, ipv4: '192.168.1.2/24', gateway: null, enabled: true },
      { name: 'Eth_03', id: 5, ipv4: '192.168.3.2/24', gateway: null, enabled: false },
      { name: 'Eth_04', id: 6, ipv4: '192.168.4.2/24', gateway: null, enabled: false },
    ]);
  }
  return ports.get(networkIp);
}

async function demoBridge(request) {
  await new Promise((resolve) => setTimeout(resolve, 600));
  if (request.command === 'reboot') {
    const id = bench.find((d) => d.networkIp === request.networkIp)?.id;
    if (!devices.find((d) => d.id === id) || devices.find((d) => d.id === id).error) {
      throw new Error(`https://${request.networkIp}/: timed out`);
    }
    demoRtacClient(request.networkIp).reboot();
    return { rebooting: true };
  }
  if (request.command === 'interfaces' || request.command === 'ip') {
    const id = bench.find((d) => d.networkIp === request.networkIp)?.id;
    const device = devices.find((d) => d.id === id);
    if (!device || device.error) throw new Error(`https://${request.networkIp}/: timed out`);
    const list = portsOf(request.networkIp);
    if (request.command === 'interfaces') return { interfaces: structuredClone(list) };
    const port = list.find((p) => p.name === request.name);
    if (!port) throw new Error(`no ${request.name} on this RTAC`);
    if (!/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(request.ip)) throw new Error(`'${request.ip}' needs a mask, e.g. ${request.ip}/24`);
    if (port.ipv4?.startsWith(`${request.networkIp}/`)) throw new Error(`${port.name} holds ${port.ipv4}, the address this RTAC is reached at; changing it would cut the connection`);
    const before = port.ipv4;
    Object.assign(port, { ipv4: request.ip, gateway: request.gateway || null });
    if (port.name === 'Eth_02') Object.assign(device, { eth02: request.ip, gateway: request.gateway || null });
    return { name: port.name, before, after: request.ip, gateway: request.gateway, changed: before !== request.ip };
  }
  if (request.command === 'eth02') {
    const id = bench.find((d) => d.networkIp === request.networkIp)?.id;
    const device = devices.find((d) => d.id === id);
    if (!device || device.error) throw new Error(`https://${request.networkIp}/: timed out`);
    const after = `${request.ip.replace(/\/24$/, '')}/24`;
    const before = device.eth02;
    Object.assign(device, { eth02: after, gateway: after.replace(/\.\d+\/24$/, '.1') });
    return { before, after, gateway: device.gateway, changed: before !== after };
  }
  if (request.command === 'vlan') {
    const vlans = vlansOf(request.switchIp);
    const at = vlans.findIndex((v) => v.vid === request.vid);
    if (request.op === 'add') {
      if (at >= 0) throw new Error(`VLAN ${request.vid} already exists`);
      vlans.push({ vid: request.vid, name: request.name, untagged: [], tagged: [] });
      vlans.sort((a, b) => a.vid - b.vid);
      return { vid: request.vid, name: request.name, vlans: structuredClone(vlans) };
    }
    if (at < 0) throw new Error(`VLAN ${request.vid} doesn't exist on the switch`);
    const vlan = vlans[at];
    if (request.op === 'rename') {
      const before = vlan.name;
      vlan.name = request.name;
      return { vid: vlan.vid, before, after: vlan.name, changed: before !== vlan.name, vlans: structuredClone(vlans) };
    }
    vlans.splice(at, 1);
    const home = vlans.find((v) => v.vid === 1);
    home.untagged = [...home.untagged, ...vlan.untagged].sort((a, b) => a - b);
    return { vid: vlan.vid, name: vlan.name, ports: vlan.untagged, vlans: structuredClone(vlans) };
  }
  if (request.command === 'move') {
    const vlans = vlansOf(request.switchIp);
    const from = Object.fromEntries(request.ports.map((p) => [p, vlans.find((v) => v.untagged.includes(p))?.vid ?? null]));
    for (const v of vlans) v.untagged = v.untagged.filter((p) => !request.ports.includes(p));
    const to = vlans.find((v) => v.vid === request.vid);
    to.untagged = [...to.untagged, ...request.ports].sort((a, b) => a - b);
    return { ports: request.ports, from, to: to.vid, changed: true, vlans: structuredClone(vlans) };
  }
  const rtacIds = new Set((request.devices ?? []).filter((d) => d.kind === 'rtac').map((d) => d.id));
  return {
    switches: (request.switches ?? ['10.42.44.12']).map((sw) => (typeof sw === 'string' ? sw : sw.ip)).map((ip) => ({
      ip,
      ports: Array.from({ length: portCount(ip) }, (_, i) => i + 1),
      error: null,
      vlans: structuredClone(vlansOf(ip)),
    })),
    devices: structuredClone(devices.filter((d) => rtacIds.has(d.id))).map((d) => {
      if (d.error) return { ...d, addresses: {} };
      const ip = bench.find((b) => b.id === d.id)?.networkIp;
      const want = (request.cardPorts ?? ['Eth_02']).filter((p) => p !== 'network');
      const addresses = Object.fromEntries(portsOf(ip).filter((p) => want.includes(p.name) && p.ipv4)
        .map((p) => [p.name, { ip: p.ipv4, gateway: p.gateway }]));
      return { ...d, addresses };
    }),
  };
}

// The AcRTAC side: a database list for the pickers, and canned upload /
// read / open runs that narrate into their job like the real bridges.
const demoProjects = [
  'Eunice_35KV_DAC', 'Eunice_35KV_REM1', 'Eunice_35KV_REM2', 'Gulfport_DAC',
  'Gulfport_SIM_Master', 'Evergreen_DAC', 'Evergreen_SIM_Master', 'Bunkie_DAC',
];

const demoCatalogClient = { listProjects: async () => [...demoProjects].sort() };

// AcRTAC on this machine, as the RTAC service uses it: export an .exp out of
// the database, import one in, open the GUI.
async function demoAcrtac(script, request, { job } = {}) {
  const step = async (line, ms = 800) => {
    await wait(ms);
    job?.log(line);
  };
  if (script === 'acrtac_open.py') {
    await step('Starting AcSELerator RTAC…');
    await step(`Opening ${request.name}…`, 1200);
    return { name: request.name, alreadyOpen: false };
  }
  if (request.command === 'export') {
    const results = [];
    for (const name of request.projects) {
      await step(`… ${name}`, 1500);
      await writeFile(path.join(request.directory, `${name}.exp`), `demo export of ${name}\n`);
      results.push({ project: name, success: true, output: `${name}.exp` });
    }
    return { results };
  }
  if (request.command === 'import_exp') {
    let name = request.name;
    for (let n = 1; demoProjects.includes(name); n++) name = `${request.name}_${n}`;
    await step(`… importing as ${name}`, 1500);
    demoProjects.push(name);
    return { name };
  }
  throw new Error(`demo: no ${request.command}`);
}

// The RTAC JSON API side (lib/rtacApi.js's methods): one fake RTAC per bench
// address, with tags that drift, connections that drop now and then, a
// project store, and a firmware upgrade that takes the device away for a
// while and brings it back on a newer FID.
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rtacs = new Map();

function fakeRtac(host) {
  const id = bench.find((d) => d.networkIp === host)?.id ?? host;
  const device = devices.find((d) => d.id === id);
  const model = id.startsWith('3350') ? 'SEL-3350' : id.startsWith('3530') ? 'SEL-3530' : id.startsWith('3532') ? 'SEL-3532' : 'SEL-3555';
  const project = () => device?.project?.name ?? 'Default';
  const tags = new Map();
  for (const [i, name] of ['R1', 'R2', 'R3'].entries()) {
    tags.set(`SEL_651R_${name}.STATUS.Breaker_Closed`, { type: 'BOOL', value: i !== 1 });
    tags.set(`SEL_651R_${name}.STATUS.Reclose_Enabled`, { type: 'BOOL', value: true });
    tags.set(`SEL_651R_${name}.ANALOGS.IA_MAG`, { type: 'REAL', value: 180 + i * 40 });
    tags.set(`SEL_651R_${name}.ANALOGS.VA_MAG`, { type: 'REAL', value: 7620 });
    tags.set(`SEL_651R_${name}.Offline`, { type: 'BOOL', value: false });
  }
  tags.set('DAC.Manager.State', { type: 'INT', value: 1 });
  tags.set('DAC.Manager.Enable', { type: 'BOOL', value: true });
  tags.set('DAC.Manager.StatusText', { type: 'STRING', value: 'Normal' });
  tags.set('SystemTags.FID', { type: 'STRING', value: '' });
  tags.set('SystemTags.CPU_Usage', { type: 'REAL', value: 12.5 });
  // Structured (IEC 61850-style) tags come back as objects; a long string.
  const quality = () => ({ validity: 'good', detailQual: { overflow: false, outOfRange: false, badReference: false, oscillatory: false, failure: false, oldData: false, inconsistent: false, inaccurate: false }, source: 'process', test: false, operatorBlocked: false });
  tags.set('SEL_651R_R1.STATUS.BKR_SPS', { type: 'SPS', value: { stVal: true, q: quality(), t: { value: '2026-12-07T14:02:11.482Z', leapSecondsKnown: true, clockFailure: false, clockNotSynchronized: false, timeAccuracy: 10 } } });
  tags.set('SEL_651R_R1.ANALOGS.IA_MV', { type: 'MV', value: { instMag: { f: 181.4 }, mag: { f: 181.2 }, q: { ...quality(), validity: 'questionable' }, t: { value: '2026-12-07T14:02:11.482Z' } } });
  // RTAC testing walkthrough: test inputs as a loaded "(test)" copy would
  // have them, and a sliver of logic — the HMI follows its inputs after a
  // scan or two, and the overcurrent alarm trips above 3000 A.
  tags.set('TEST_IN.BKR_2B_52A.stVal', { type: 'BOOL', value: false });
  tags.set('TEST_IN.IA_2B.instMag.f', { type: 'REAL', value: 0 });
  tags.set('HMI_Binaries.SEL_751_2C_2B_52A.stVal', { type: 'BOOL', value: false });
  tags.set('HMI_Analogs.SEL_751_2C_2B_IA.instMag.f', { type: 'REAL', value: 0 });
  tags.set('Logic.OC_ALARM_2B', { type: 'BOOL', value: false });
  const solve = () => {
    const ia = tags.get('TEST_IN.IA_2B.instMag.f').value;
    tags.get('HMI_Binaries.SEL_751_2C_2B_52A.stVal').value = tags.get('TEST_IN.BKR_2B_52A.stVal').value;
    tags.get('HMI_Analogs.SEL_751_2C_2B_IA.instMag.f').value = ia;
    tags.get('Logic.OC_ALARM_2B').value = ia > 3000;
  };
  tags.set('DAC.Manager.LastEventDescription', { type: 'STRING', value: 'Fault isolated between R932 and R87954; restoration offered from Alexandria at 7.40 A margin; awaiting operator acknowledge' });
  const files = new Set([`${project()}.exp`, 'Default.exp']);
  const commands = new Map();
  const groups = new Map();
  const release = model === 'SEL-3555' ? 'R154' : model === 'SEL-3530' ? 'R151' : 'R152';
  const state = { fid: `${model}-${release}-V2-Z${id.endsWith('2') ? '007' : '008'}003-D20250410`, down: 0, staged: null };
  const online = (n) => ['Online', 'Online', 'Online', 'Offline', 'Disabled'][n % 5];

  const reach = async (ms = 150) => {
    await wait(ms);
    if (!device || device.error) throw Object.assign(new Error(`${host}/api/v1: timed out`), { status: null });
    if (state.down > Date.now()) throw Object.assign(new Error(`${host}/api/v1: ECONNREFUSED`), { status: null });
  };
  const drift = () => {
    for (const [name, tag] of tags) {
      if (tag.type === 'REAL' && /IA_MAG|CPU/.test(name)) tag.value = Math.round((tag.value + (Math.random() - 0.5) * 6) * 10) / 10;
    }
    if (Math.random() < 0.08) {
      const t = tags.get('SEL_651R_R3.STATUS.Breaker_Closed');
      t.value = !t.value;
    }
  };
  const values = (names) => names.filter((n) => tags.has(n)).map((n) => ({ Name: n, Value: tags.get(n).value }));

  return {
    close() {},
    async id() {
      await reach();
      return {
        SerialNumber: `1${String(host.split('.').pop()).padStart(9, '0')}`,
        BIOSVersion: 'R104-V1',
        RemoteOutOfBandManagement: 'Disabled',
        FID: { Raw: state.fid, Product: model, Type: state.fid.match(/-(R\d+)-/)?.[1], Version: { Major: 2, Minor: 0 }, BuildId: 'b2093', Date: '2025-04-10' },
        Firmware: { Hash: { SHA256: 'a3f1…' } },
        Hardware: { SystemVersion: 'R2' },
        LicensedFeatures: [{ Id: 'DNP', Name: 'DNP3' }, { Id: '61850', Name: 'IEC 61850' }, { Id: 'LOGIC', Name: 'IEC 61131 Logic' }],
      };
    },
    async status() {
      await reach();
      const boot = new Date(Date.now() - 1000 * 3600 * (30 + host.length));
      return {
        Enabled: true,
        Online: true,
        Project: { State: device.project?.state === 'running' ? 'Running' : 'Stopped' },
        Memory: { UsedBytes: 2.1e9, AvailableBytes: 5.9e9 },
        Storage: { UsedBytes: 11.4e9, AvailableBytes: 52.3e9 },
        Time: { Value: new Date().toISOString(), Source: 'IRIG-B', Accuracy: '1 µs' },
        BootTime: boot.toISOString(),
        UpTime: '1 day, 6:12:44',
        OnlineTime: boot.toISOString(),
        RAID: { Status: 'Healthy', UsedBytes: 11.4e9, AvailableBytes: 52.3e9 },
      };
    },
    async fingerprint() {
      await reach();
      return `fp-${project()}-${state.fid}-${id === '3350-2' ? 'edited' : 'clean'}`;
    },
    async systemSettings() {
      await reach();
      return { NominalFrequency: 60, StationName: project().replace(/_.*/, ''), DeviceGUID: `guid-${id}`, CompanyName: 'CLECO' };
    },
    async connections() {
      await reach();
      const n = Math.floor(Date.now() / 7000);
      return ['SEL_651R_R1', 'SEL_651R_R2', 'SEL_651R_R3', 'DMS_SCADA', 'SIM_MASTER'].map((name, i) => ({
        Name: name,
        Manufacturer: 'SEL',
        Model: i < 3 ? 'SEL-651R' : 'DNP3',
        Service: i < 3 ? 'DNP3 Client' : 'DNP3 Server',
        DeviceGUID: `g-${i}`,
        VirtualPort: 20000 + i,
        Status: i === 2 ? online(n) : i === 4 ? 'Disabled' : 'Online',
        MessageCount: { Status: { Failures: i === 2 ? 14 + (n % 9) : 0, Successes: 4000 + n * (i + 1) }, Total: { Sent: 4100 + n * 3, Received: 4080 + n * 3 } },
        Egress: [{ Physical: 'Eth_02', Interface: 'Eth_02', Address: `172.16.14.${30 + i}`, Port: 20000 }],
        Ingress: [],
      }));
    },
    async network() {
      await reach();
      const iface = (name, link, ip) => ({
        Name: name, MACAddress: `00:30:A7:4D:2E:${(name.length * 7).toString(16).padStart(2, '0').toUpperCase()}`, Link: link, Enabled: link,
        IPv4: ip ? { IPAddress: ip } : undefined,
        Statistics: {
          Received: { Bytes: link ? 81234567 : 0, Packets: { Success: link ? 412345 : 0, Error: name === 'Eth_02' ? 3 : 0, Drop: 0 } },
          Transmitted: { Bytes: link ? 61234567 : 0, Packets: { Success: link ? 398765 : 0, Error: 0, Drop: 0, Collision: 0 } },
        },
      });
      return {
        Hostname: id, DNSSuffixes: [], DNSServers: [], HTTPRedirectEnabled: true,
        Interfaces: [iface('Eth_01', true, `${host}/24`), iface('Eth_02', true, device.eth02), iface('Eth_03', false), iface('Eth_04', false), iface('Eth_F', true)],
      };
    },
    async ports() {
      await reach();
      return { Ethernet: [
        { Interface: 'Eth_01', Enabled: true, TCP: [{ Port: 443, State: 'Transient', Service: 'HTTPS' }, { Port: 22, State: 'Transient', Service: 'SSH' }], UDP: [] },
        { Interface: 'Eth_02', Enabled: true, TCP: [{ Port: 20000, State: 'Transient', Service: 'DNP3' }, { Port: 102, State: 'Transient', Service: 'IEC 61850 MMS' }], UDP: [{ Port: 20000, State: 'Closed', Service: 'DNP3' }] },
        { Interface: 'Eth_03', Enabled: false },
      ] };
    },
    async symbols(filter) {
      await reach();
      const re = new RegExp(`^${String(filter ?? '*').split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
      return [...tags].filter(([n]) => re.test(n)).map(([Name, t]) => ({ Name, Type: t.type, Task: 'Main' }));
    },
    async readSymbol(name) {
      await reach(60);
      if (!tags.has(name)) throw Object.assign(new Error(`logic-engine/symbols/${name}: HTTP 404: Not Found`), { status: 404 });
      return { Name: name, Value: tags.get(name).value };
    },
    async writeSymbol(name, value) {
      await reach();
      const tag = tags.get(name);
      if (!tag) throw Object.assign(new Error(`logic-engine/symbols/${name}: HTTP 404: Not Found`), { status: 404 });
      if (tag.type === 'BOOL' && typeof value !== 'boolean') throw Object.assign(new Error('HTTP 400: The format of data invalid.'), { status: 400 });
      if (tag.type !== 'STRING' && tag.type !== 'BOOL' && typeof value !== 'number') throw Object.assign(new Error('HTTP 400: The format of data invalid.'), { status: 400 });
      tag.value = value;
      if (name.startsWith('TEST_IN.')) setTimeout(solve, 300);
      return null;
    },
    async createGroup(names) {
      await reach();
      const gid = `g${groups.size + 1}-${Date.now()}`;
      groups.set(gid, names);
      return gid;
    },
    async deleteGroup(gid) {
      groups.delete(gid);
      return null;
    },
    async readGroup(gid) {
      await reach(60);
      return values(groups.get(gid) ?? []).map((v) => ({ name: v.Name, value: v.Value }));
    },
    async streamGroup(gid, onValues, signal) {
      await reach();
      const names = groups.get(gid) ?? [];
      let last = new Map();
      const tick = () => {
        drift();
        const now = values(names);
        const changed = now.filter((v) => last.get(v.Name) !== JSON.stringify(v.Value));
        last = new Map(now.map((v) => [v.Name, JSON.stringify(v.Value)]));
        if (changed.length) onValues(changed.map((v) => ({ name: v.Name, value: v.Value })));
      };
      tick();
      await new Promise((resolve, reject) => {
        const timer = setInterval(() => {
          if (state.down > Date.now()) {
            clearInterval(timer);
            reject(new Error(`${host}: connection reset`));
          } else tick();
        }, 1000);
        signal?.addEventListener('abort', () => {
          clearInterval(timer);
          reject(new Error('Aborted'));
        }, { once: true });
      });
      return { streamed: true };
    },
    async projects() {
      await reach();
      return [...files].sort();
    },
    async uploadProject(_filePath, name, onProgress) {
      await reach();
      for (let p = 0.1; p <= 1; p += 0.1) {
        await wait(250);
        onProgress?.(p);
      }
      files.add(name);
      return name;
    },
    async deleteProject(file) {
      await reach();
      if (!files.delete(file)) throw Object.assign(new Error(`projects/${file}: HTTP 404: Not Found`), { status: 404 });
      return null;
    },
    async command(name, command) {
      await reach();
      const cid = `c${commands.size + 1}`;
      const steps = command === 'Reload'
        ? ['Reloading...', 'Complete']
        : ['Validating...', 'Loading Settings...', 'Loading Binaries...', 'Committing...', 'Reconfiguring...', 'Complete'];
      commands.set(cid, { started: Date.now(), steps, name, command });
      return cid;
    },
    async commandLogs(_name, cid) {
      await reach(80);
      const c = commands.get(cid);
      const shown = c.steps.slice(0, Math.min(c.steps.length, 1 + Math.floor((Date.now() - c.started) / 900)));
      if (shown.length === c.steps.length && c.command === 'Activate' && device) {
        device.project = { name: c.name, state: 'running' };
      }
      return shown.map((m) => ({ Type: 'Information', Message: m }));
    },
    /** Not an API call: the web page's Reboot (demoBridge) lands here. */
    reboot() {
      state.down = Date.now() + 1000 + 25_000;
    },
    async downloadActive(toFile) {
      await reach(1500);
      const { writeFile } = await import('node:fs/promises');
      await writeFile(toFile, `DEMO .exp of ${project()} from ${id}\n`);
    },
    async stageFirmware(_filePath, name, onProgress) {
      await reach();
      for (let p = 0.05; p <= 1; p += 0.05) {
        await wait(200);
        onProgress?.(p);
      }
      state.staged = name;
      return null;
    },
    async upgradeFirmware() {
      await reach();
      if (!state.staged) throw Object.assign(new Error('HTTP 404: no staged firmware'), { status: 404 });
      state.down = Date.now() + 35_000;
      state.fid = state.fid.replace(/-Z\d{6}/, `-Z${String(Number(state.fid.match(/-Z(\d{6})/)[1]) + 1000).padStart(6, '0')}`)
        .replace(/-R(\d+)-/, (_, r) => `-R${Number(r) + 1}-`);
      state.staged = null;
      return null;
    },
  };
}

function demoRtacClient(host) {
  if (!rtacs.has(host)) rtacs.set(host, fakeRtac(host));
  return rtacs.get(host);
}

// Relays over Telnet: canned SEL ASCII answers that drift a little.
const relayModels = {
  '10.42.44.60': { fid: 'SEL-351S-6-R514-V0-Z105104-D20230308', part: '0351S61H3351321', serial: '1213140021', devid: 'FEEDER 1 351S', group: 1, ctr: 120, ptr: '180.00', eth: { 5: ['10.42.44.60', '10.42.44.1', 'DNP'] } },
  '10.42.44.61': { fid: 'SEL-651R-2-R411-V1-Z007003-D20240115', part: '0651R2XAX4A1BB', serial: '1229055105', devid: 'R932 RECLOSER', group: 2, ctr: 500, ptr: '120.00', eth: { 5: ['10.42.44.61', '10.42.44.1', 'DNP'], F: ['192.168.1.20', '', 'SEL'] } },
  '10.42.44.62': { fid: 'SEL-751-R312-V0-Z020009-D20231011', part: '0751A1A1A0X7', serial: '1240081177', devid: 'MOTOR 751', group: 1, ctr: 60, ptr: '35.00', eth: { 1: ['10.42.44.62', '10.42.44.1', 'MODBUS'] } },
};

function fakeRelay(device) {
  const info = relayModels[device.networkIp];
  const pad = (s, n) => String(s).padEnd(n);
  const head = () => {
    const now = new Date();
    return `${pad(info.devid, 30)}Date: ${now.toLocaleDateString('en-US')}  Time: ${now.toTimeString().slice(0, 8)}\n${pad('STATION A', 30)}Serial Number: ${info.serial}\n`;
  };
  const jitter = (v, d) => (v + (Math.random() - 0.5) * d).toFixed(1);
  const answers = {
    ID: () => [`"FID=${info.fid}","0B8E"`, `"BFID=SLBT-3CF1-R102-V0-Z001001-D20200115","0910"`, `"CID=0x5A3C","0219"`,
      `"DEVID=${info.devid}","04A1"`, `"DEVCODE=103","0313"`, `"PARTNO=${info.part}","05F2"`, `"SERIALNO=${info.serial}","04D0"`,
      `"CONFIG=11221121","03E4"`].join('\n'),
    STA: () => `${head()}\nFID=${info.fid}\nCID=0x5A3C\n\nSELF TESTS (W=Warn)\n FPGA  GPSB  HMI   RAM   ROM   CR_RAM  NON_VOL  CLOCK  CID_FILE\n OK    OK    OK    OK    OK    OK      OK       OK     OK\n\n Offset IA   IB   IC   IN   VA   VB   VC\n        OK   OK   OK   OK   OK   OK   OK\n\n PS_VDC  +5V    +3.3V  +2.5V  +1.2V  +15V   -15V\n         5.02   3.31   2.50   1.20   14.9   -15.0\n\nRelay Enabled`,
    MET: () => `${head()}\n                  A          B          C          N          G\nI MAG (A)     ${jitter(212, 6)}      ${jitter(208, 6)}      ${jitter(215, 6)}        ${jitter(4, 1)}        ${jitter(5, 1)}\nI ANG (DEG)      -31.2     -151.0       89.4      120.1     -40.0\n\n                 AB         BC         CA\nV MAG (KV)     ${jitter(13.2, 0.04)}      ${jitter(13.2, 0.04)}      ${jitter(13.2, 0.04)}\nV ANG (DEG)       30.0      -90.0      150.0\n\nMW               ${jitter(4.61, 0.1)}\nMVAR             ${jitter(1.42, 0.05)}\nPF               0.96 LAG\n\nFREQ (Hz)        ${jitter(60.0, 0.02)}`,
    TAR: () => `${head()}\n  ENABLED  TRIP     INST     COMM     SOTF     51       A        B\n     1        0        0        0        0        0        0        0\n  C        G        N        RCRS     RCLO     79LO     81       ZONE\n     0        0        0        1        0        0        0        0`,
    HIS: () => `${head()}\n#    DATE       TIME          EVENT     LOCAT   CURR  FREQ  GRP  SHOT  TARGETS\n1    12/04/2026 14:02:11.233  AG T     2.31    1840  60.00  1    0     TRIP INST A G\n2    12/03/2026 09:41:57.805  TRIG     $$$$$$  212   60.00  1    0\n3    11/28/2026 22:15:03.117  BC T     4.80    2210  59.99  1    1     TRIP 51 B C`,
    GRO: () => `Active Group = ${info.group}`,
    SHO: (args) => {
      const [cls, n] = args;
      if (!cls) {
        return `${head()}\nGroup ${info.group}\nGroup Settings:\nRID      := ${info.devid}\nTID      := STATION A\nCTR      := ${info.ctr}      CTRN     := ${info.ctr}\nPTR      := ${info.ptr}   PTRS     := ${info.ptr}\nZ1MAG    := 7.80     Z1ANG    := 83.97\nE50P     := 1        E51P     := 1\n50P1P    := 15.00    51PP     := 2.00\n51PC     := U3       51PTD    := 3.00\nE79      := 3        79OI1    := 30.00\n\nTrip Logic:\nTR       := M1P + Z1G + 51PT + 51GT\nULTR     := !(50L + 51G)`;
      }
      if (cls.toUpperCase() === 'G') return `${head()}\nGlobal Settings:\nTGR      := 180      NFREQ    := 60\nPHROT    := ABC      DATE_F   := MDY\nDST      := Y        UTCOFF   := -5.0`;
      if (/^[1-6]$/.test(cls)) return answers.SHO([]).replace(`Group ${info.group}`, `Group ${cls}`);
      if (cls.toUpperCase() === 'P') {
        const e = info.eth[String(n ?? '').toUpperCase()];
        if (!e) return `${head()}\nPort ${n}\nPROTO    := SEL      SPEED    := 9600\nBITS     := 8        PARITY   := N`;
        return `${head()}\nPort ${n}\nEPORT    := Y        IPADDR   := ${e[0]}\nSUBNETM  := 255.255.255.0\nDEFRTR   := ${e[1]}\nETCPKA   := Y        KAIDLE   := 10\nPROTO    := ${e[2]}\nDNPADR   := 10       DNPPNUM  := 20000`;
      }
      if (cls.toUpperCase() === 'L') return `${head()}\nSELogic Group ${n ?? 1}\nSV1      := IN101 * !52A\nOUT101   := TRIP\nOUT102   := CLOSE`;
      if (cls.toUpperCase() === 'R') return `${head()}\nReport Settings:\nSER1     := IN101 IN102 52A TRIP CLOSE\nER       := /50P1 /51G`;
      if (cls.toUpperCase() === 'F') return `${head()}\nFront Panel Settings:\nFP_TO    := 15       FP_CONT  := 5\nDISP_ER  := Y`;
      return 'Invalid Command';
    },
    SER: () => `${head()}\n#    DATE       TIME           ELEMENT    STATE\n1    12/04/2026 14:02:11.233  IN101      Asserted\n2    12/04/2026 14:02:11.251  TRIP       Asserted\n3    12/04/2026 14:02:11.302  52A        Deasserted\n4    12/04/2026 14:02:16.310  CLOSE      Asserted\n5    12/04/2026 14:02:16.371  52A        Asserted`,
  };
  return {
    close() {},
    async command(cmd) {
      await wait(250);
      if (!info) throw new Error(`${device.networkIp}:${device.telnetPort ?? 23}: ECONNREFUSED`);
      if (device.password && device.password !== 'OTTER') throw new Error(`${device.networkIp}: the relay refused the level 1 password`);
      const word = cmd.trim().split(/\s+/)[0].toUpperCase();
      if (word === 'CEV') {
        await wait(1500);
        return `"FID=${info.fid}","0B8E"\n"EVENT","LOCATION","HZ","SHOT","TARGETS"\n"AG T",2.31,60.00,0,"TRIP INST A G"\n…compressed event data…`;
      }
      return answers[word]?.(cmd.trim().split(/\s+/).slice(1)) ?? 'Invalid Command';
    },
  };
}

function demoRelayClient(device) {
  return fakeRelay(device);
}

/** The AcRTAC import half of loading a test copy (services/rtacTests.js),
 *  as the Tools pane's import job would run it. */
function demoAcrtacImporter(jobs) {
  return {
    async import(_files, { items, deviceType, firmware }) {
      const job = jobs.start(`AcRTAC import: ${items[0].name}`, async (handle) => {
        handle.log(`Importing ${items[0].name} into AcRTAC as ${deviceType} ${firmware}…`);
        const { name } = await demoAcrtac('acrtac_import.py', { command: 'import_exp', name: items[0].name }, { job: handle });
        return { results: [{ name, success: true }] };
      });
      return { job: job.id };
    },
  };
}

export { demoAcrtacImporter };
export { demoAcrtac, demoBridge, demoCatalogClient, demoRdpCheck, demoRdpLaunch, demoRelayClient, demoRtacClient };
