import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { RemoteDesktopService, probe, rdpFile } from '../services/remoteDesktop.js';
import { validateDevices } from '../services/testNetwork.js';

test('remote desktop: .rdp names the address and the bench user, never a password', () => {
  assert.equal(rdpFile({ networkIp: '10.0.0.9', user: 'operator', password: 'x' }),
    'full address:s:10.0.0.9\r\nusername:s:operator\r\nprompt for credentials:i:0\r\nscreen mode id:i:2\r\n');
  assert.doesNotMatch(rdpFile({ networkIp: '10.0.0.9' }), /username|password/);
});

test('remote desktop: opens a bench PC through its .rdp; refuses anything else', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rdp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const launched = [];
  const svc = new RemoteDesktopService({
    dir,
    testNetwork: {
      devices: async () => [
        { id: 'HMI 1', kind: 'pc', networkIp: '10.0.0.70', user: 'operator' },
        { id: '3555-1', kind: 'rtac', networkIp: '10.0.0.1' },
      ],
    },
    launch: async (file) => { launched.push(file); },
  });
  const { file } = await svc.open('HMI 1');
  assert.equal(path.basename(file), 'HMI_1.rdp');
  assert.deepEqual(launched, [file]);
  assert.match(await readFile(file, 'utf8'), /full address:s:10\.0\.0\.70\r\nusername:s:operator/);
  await assert.rejects(svc.open('3555-1'), /not a PC/);
  await assert.rejects(svc.open('nope'), /not in the bench/);
});

test('remote desktop: the scan check says whether the port answers', async () => {
  const server = net.createServer((s) => s.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  assert.equal(await probe('127.0.0.1', port), null);
  await new Promise((resolve) => server.close(resolve));
  assert.match(await probe('127.0.0.1', port, 500), /ECONNREFUSED|no answer/);
});

test('bench: a PC needs a network IP and keeps a user, no password', () => {
  const [pc] = validateDevices([{ id: 'HMI', kind: 'pc', networkIp: '10.0.0.70', switch: '', user: ' operator ', password: 'x' }]);
  assert.deepEqual(pc, { id: 'HMI', kind: 'pc', networkIp: '10.0.0.70', port: '', switch: '', user: 'operator' });
  assert.throws(() => validateDevices([{ id: 'HMI', kind: 'pc', networkIp: '', switch: '' }]), /network IP is required/);
});
