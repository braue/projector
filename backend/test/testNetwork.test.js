// The test network service: the bench table's rules, the legacy VLAN Deploy
// table carried over, and scans (the bridge swapped for a function).

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TestNetworkService, validateDevices } from '../services/testNetwork.js';

test('test network: bench rows are cleaned, RTACs need an address, nothing repeats', () => {
  assert.deepEqual(validateDevices([
    { id: ' 3555-1 ', networkIp: '10.42.44.34', port: '03' },
    { id: 'Pi', kind: 'other', networkIp: '', port: '24' },
  ]), [
    { id: '3555-1', kind: 'rtac', networkIp: '10.42.44.34', port: '3', switch: '10.42.44.12' },
    { id: 'Pi', kind: 'other', networkIp: '', port: '24', switch: '10.42.44.12' },
  ]);
  assert.throws(() => validateDevices([{ id: 'a', port: '3' }]), /a network IP is required/);
  assert.throws(() => validateDevices([{ id: 'a', networkIp: '10.0.0.300', port: '3' }]), /not an IPv4/);
  assert.throws(() => validateDevices([
    { id: 'a', networkIp: '10.0.0.1', port: '3' }, { id: 'b', networkIp: '10.0.0.2', port: '3' },
  ]), /share the switch port 3/);
  // logins: an RTAC's user + password kept, blanks dropped; not on "other"
  assert.deepEqual(validateDevices([
    { id: 'r', networkIp: '10.0.0.9', port: '9', user: ' ops ', password: 'x1' },
    { id: 's', networkIp: '10.0.0.8', port: '8', user: '', password: ' ' },
    { id: 'o', kind: 'other', port: '7', user: 'u', password: 'p' },
  ]).map(({ id, user, password }) => [id, user, password]), [['r', 'ops', 'x1'], ['s', undefined, undefined], ['o', undefined, undefined]]);
  // two non-RTACs without addresses are not a duplicate
  assert.equal(validateDevices([
    { id: 'a', kind: 'other', port: '1' }, { id: 'b', kind: 'other', port: '2' },
  ]).length, 2);
});

test('test network: legacy table carried over; one scan shared; event after', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'testnet-'));
  try {
    await mkdir(path.join(dir, 'tools', 'vlan-deploy'), { recursive: true });
    await writeFile(path.join(dir, 'tools', 'vlan-deploy', 'devices.json'),
      JSON.stringify([{ id: '3555-1', networkIp: '10.42.44.34', port: '3' }]));
    const published = [];
    let calls = 0;
    const svc = new TestNetworkService({
      dataDir: dir,
      jobs: null,
      events: { publish: (type) => published.push(type) },
      bridge: async (request) => {
        calls += 1;
        return { switches: request.switches.map((ip) => ({ ip, ports: [], vlans: [], error: null })), devices: [] };
      },
    });
    await svc.init();
    assert.deepEqual(await svc.devices(), [{ kind: 'rtac', id: '3555-1', networkIp: '10.42.44.34', port: '3', switch: '10.42.44.12' }]);
    const [a, b] = await Promise.all([svc.scan(), svc.scan()]);
    assert.equal(calls, 1);
    assert.equal(a, b);
    assert.equal(a.bench[0].id, '3555-1');
    assert.deepEqual(published, ['test-network']);
    assert.equal(svc.state().scan, a);
    assert.equal(a.switches[0].name, 'Switch');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('test network: a move goes by the scanned bench, one at a time, and patches the VLANs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'testnet-'));
  try {
    const calls = [];
    let active = 0;
    const svc = new TestNetworkService({
      dataDir: dir,
      jobs: null,
      bridge: async (request) => {
        if (request.command !== 'move') {
          return { switches: [{ ip: '10.42.44.12', ports: [3], vlans: [], error: null }], devices: [] };
        }
        active += 1;
        assert.equal(active, 1, 'moves overlap');
        calls.push(request);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { ports: request.ports, from: {}, to: request.vid, changed: true,
          vlans: [{ vid: request.vid, name: 'x', untagged: [3], tagged: [] }] };
      },
    });
    await assert.rejects(svc.move({ switchIp: '10.42.44.12', devices: ['3555-1'], vid: 14 }), /not on the test network/);
    await svc.saveDevices([{ id: '3555-1', kind: 'rtac', networkIp: '10.0.0.1', port: '3' },
      { id: '3532-3', kind: 'rtac', networkIp: '10.0.0.2', port: '4' }]);
    await assert.rejects(svc.move({ switchIp: '10.9.9.9', devices: ['3555-1'], vid: 14 }), /no switch at 10.9.9.9/);
    await svc.scan();
    const [a, b] = await Promise.all([
      svc.move({ switchIp: '10.42.44.12', devices: ['3555-1', '3532-3'], vid: 14 }),
      svc.move({ switchIp: '10.42.44.12', devices: ['3555-1'], vid: 16 }),
    ]);
    // several devices are one bridge call (one switch save); moves never overlap
    assert.deepEqual(calls.map((c) => [c.ports, c.vid]), [[[3, 4], 14], [[3], 16]]);
    assert.equal(a.to, 14);
    assert.equal(b.scan.switches[0].vlans[0].vid, 16);
    assert.equal(svc.state().scan.switches[0].vlans[0].vid, 16);
    await assert.rejects(svc.move({ switchIp: '10.42.44.12', devices: ['3555-1'], vid: 5000 }), /1-4094/);
    await assert.rejects(svc.move({ switchIp: '10.42.44.12', devices: [], vid: 14 }), /at least one device/);
    await assert.rejects(svc.move({ switchIp: '10.42.44.12', devices: ['3555-1', 'nope'], vid: 14 }), /nope is not on/);
    // a device on no switch has no port to move (never port 0)
    await svc.saveDevices([{ id: '3555-1', kind: 'rtac', networkIp: '10.0.0.1', port: '3' },
      { id: 'Loose', kind: 'rtac', networkIp: '10.0.0.3', switch: '', port: '' }]);
    await svc.scan();
    const before = calls.length;
    await assert.rejects(svc.move({ switchIp: '10.42.44.12', devices: ['Loose'], vid: 14 }), /Loose is on no switch port/);
    assert.equal(calls.length, before);
    await assert.rejects(svc.setEth02({ device: '3555-1', ip: '172.16.14' }), /not an IPv4/);
    await assert.rejects(svc.setEth02({ device: 'nope', ip: '172.16.14.10' }), /not on the test network/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('test network: VLAN add / rename / delete is checked, queued with moves, and patches the VLANs', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'testnet-'));
  try {
    const calls = [];
    let active = 0;
    const svc = new TestNetworkService({
      dataDir: dir,
      jobs: null,
      bridge: async (request) => {
        if (!request.command) {
          return { switches: [{ ip: '10.42.44.12', ports: [3], vlans: [], error: null }], devices: [] };
        }
        active += 1;
        assert.equal(active, 1, 'switch writes overlap');
        calls.push(request);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return { vid: request.vid, vlans: [{ vid: request.vid, name: request.name ?? '', untagged: [], tagged: [] }] };
      },
    });
    await svc.saveDevices([{ id: '3555-1', kind: 'rtac', networkIp: '10.0.0.1', port: '3' }]);
    await svc.scan();
    const ip = '10.42.44.12';
    const [, renamed] = await Promise.all([
      svc.editVlan({ switchIp: ip, op: 'add', vid: 18, name: ' Test ' }),
      svc.editVlan({ switchIp: ip, op: 'rename', vid: 18, name: 'Eunice' }),
      svc.move({ switchIp: ip, devices: ['3555-1'], vid: 18 }),
      svc.editVlan({ switchIp: ip, op: 'delete', vid: 18, name: 'ignored' }),
    ]);
    assert.deepEqual(calls.map((c) => [c.command, c.op, c.name]),
      [['vlan', 'add', 'Test'], ['vlan', 'rename', 'Eunice'], ['move', undefined, undefined], ['vlan', 'delete', undefined]]);
    assert.equal(renamed.scan.switches[0].vlans[0].name, 'Eunice');
    assert.equal(svc.state().scan.switches[0].vlans[0].vid, 18);
    await assert.rejects(svc.editVlan({ switchIp: ip, op: 'delete', vid: 1 }), /can't be deleted/);
    await assert.rejects(svc.editVlan({ switchIp: ip, op: 'add', vid: 0, name: 'x' }), /1-4094/);
    await assert.rejects(svc.editVlan({ switchIp: ip, op: 'add', vid: 19, name: ' ' }), /name is required/);
    await assert.rejects(svc.editVlan({ switchIp: ip, op: 'add', vid: 19, name: 'x'.repeat(129) }), /at most 128/);
    await assert.rejects(svc.editVlan({ switchIp: ip, op: 'merge', vid: 19 }), /op must be/);
    assert.equal(calls.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('test network: switches listed, relays and per-switch ports in the bench', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'testnet-'));
  try {
    const svc = new TestNetworkService({
      dataDir: dir,
      jobs: null,
      settings: { get: async () => ({ testNetwork: { switchIp: '10.42.44.13' } }) },
      bridge: async (request) => ({
        switches: request.switches.map((ip) => ({ ip, ports: [1], vlans: [], error: null })),
        devices: [{ id: 'R', eth02: null, gateway: null, project: null, error: null }],
      }),
    });
    // before any are saved: the switch the pane remembered
    assert.deepEqual(await svc.switches(), [{ name: 'Switch', ip: '10.42.44.13' }]);
    await svc.saveSwitches([{ name: 'Bench A', ip: '10.42.44.12' }, { name: ' ', ip: '10.42.44.14' }]);
    assert.deepEqual(await svc.switches(), [{ name: 'Bench A', ip: '10.42.44.12' }, { name: '10.42.44.14', ip: '10.42.44.14' }]);
    await assert.rejects(svc.saveSwitches([{ ip: '1.2.3.4' }, { ip: '1.2.3.4' }]), /share the IP/);

    const saved = await svc.saveDevices([
      { id: 'R', networkIp: '10.0.0.1', port: '3' },
      { id: '351', kind: 'relay', networkIp: '10.0.0.2', port: '3', switch: '10.42.44.14', telnetPort: '23', password: ' TAIL ' },
      { id: '651', kind: 'relay', networkIp: '10.0.0.3', port: '4', telnetPort: '2323' },
    ]);
    assert.deepEqual(saved, [
      { id: 'R', kind: 'rtac', networkIp: '10.0.0.1', port: '3', switch: '10.42.44.12' },
      { id: '351', kind: 'relay', networkIp: '10.0.0.2', port: '3', switch: '10.42.44.14', password: 'TAIL' },
      { id: '651', kind: 'relay', networkIp: '10.0.0.3', port: '4', switch: '10.42.44.12', telnetPort: 2323 },
    ]);
    await assert.rejects(svc.saveDevices([{ id: 'x', kind: 'relay', port: '1' }]), /x network IP is required/);
    await assert.rejects(svc.saveDevices([{ id: 'x', networkIp: '10.0.0.1', port: '1', switch: '9.9.9.9' }]), /no switch at 9.9.9.9/);
    await assert.rejects(svc.saveDevices([
      { id: 'a', networkIp: '10.0.0.1', port: '3' }, { id: 'b', networkIp: '10.0.0.2', port: '3' },
    ]), /share the switch port 3 on 10.42.44.12/);

    let asked = null;
    const plainBridge = svc.bridge;
    svc.bridge = async (request) => {
      asked = request.cardPorts;
      return plainBridge(request);
    };
    svc.relays = { scanRow: async (d) => ({ id: d.id, kind: 'relay', model: 'SEL-351S', fid: 'F', error: null }) };
    svc.rtacs = { scanFid: async (d) => (d.id === 'R' ? 'SEL-3555-R154-V2-Z009003-D20250410' : null) };
    const scan = await svc.scan();
    assert.equal(scan.devices.find((d) => d.id === 'R').fid, 'SEL-3555-R154-V2-Z009003-D20250410');
    assert.deepEqual(asked, []);   // no card port set: no port read
    svc.settings = { get: async () => ({ testNetworkCardPort: 'Eth_F' }) };
    assert.deepEqual(await svc.cardPorts(), ['Eth_F']);
    svc.settings = { get: async () => ({ testNetworkCardPort: 'bogus' }) };
    assert.deepEqual(await svc.cardPorts(), []);
    assert.deepEqual(scan.switches.map((s) => [s.name, s.ip]), [['Bench A', '10.42.44.12'], ['10.42.44.14', '10.42.44.14']]);
    assert.deepEqual(scan.devices.map((d) => [d.id, d.kind]), [['R', 'rtac'], ['351', 'relay'], ['651', 'relay']]);
    // a switch's new address: its devices follow
    await svc.saveSwitches([{ name: 'Bench A', ip: '10.42.44.12' }, { name: 'B', ip: '10.42.44.15' }], { '10.42.44.14': '10.42.44.15' });
    assert.equal((await svc.devices()).find((d) => d.id === '351').switch, '10.42.44.15');
    // a removed switch: its devices are left on none
    await svc.saveSwitches([{ name: 'Bench A', ip: '10.42.44.12' }]);
    const left = (await svc.devices()).find((d) => d.id === '351');
    assert.deepEqual([left.switch, left.port], ['', '']);
    // no switch: no port needed, and none kept
    const loose = await svc.saveDevices([{ id: 'x', kind: 'relay', networkIp: '10.0.0.9', switch: '', port: '7' },
      { id: 'y', kind: 'other', switch: '', port: '' }]);
    assert.deepEqual(loose.map((d) => [d.switch, d.port]), [['', ''], ['', '']]);
    await svc.saveSwitches([]);
    assert.deepEqual(await svc.switches(), []);
    assert.equal((await svc.scan()).switches.length, 0);
    await assert.rejects(svc.move({ switchIp: '10.42.44.14', devices: ['R'], vid: 2 }), /no switch at/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
