// Bench PCs: a scan checks each answers on the Remote Desktop port, and
// opening one starts Windows Remote Desktop (mstsc) on it — through a small
// .rdp file, so the bench row's user is filled in. No password is kept here:
// Remote Desktop asks for it, and Windows remembers it if told to.

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { httpError } from '../lib/http.js';

const RDP_PORT = 3389;
const PROBE_MS = 2000;

/** Whether `host` takes a TCP connection on `port` within `timeoutMs`;
 *  resolves to null when it does, else why not. */
function probe(host, port = RDP_PORT, timeoutMs = PROBE_MS) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (error) => {
      socket.destroy();
      resolve(error);
    };
    socket.setTimeout(timeoutMs, () => done(`no answer on port ${port}`));
    socket.once('connect', () => done(null));
    socket.once('error', (err) => done(`${err.code ?? err.message} on port ${port}`));
  });
}

/** The .rdp file for `device`: its address, and its user when the bench
 *  names one. */
function rdpFile(device) {
  const lines = [`full address:s:${device.networkIp}`];
  if (device.user) lines.push(`username:s:${device.user}`);
  lines.push('prompt for credentials:i:0', 'screen mode id:i:2');
  return `${lines.join('\r\n')}\r\n`;
}

/** Start mstsc on `file`, left running on its own. */
function launchMstsc(file) {
  if (process.platform !== 'win32') throw httpError(400, 'Remote Desktop opens on Windows only');
  const child = spawn('mstsc', [file], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

class RemoteDesktopService {
  constructor({ testNetwork, launch = launchMstsc, check = probe, dir = path.join(os.tmpdir(), 'projector-rdp') }) {
    this.testNetwork = testNetwork;
    this.launch = launch;
    this.check = check;
    this.dir = dir;
  }

  /** A scan's row for one PC; `error` says why Remote Desktop can't reach it. */
  async scanRow(device) {
    return { id: device.id, kind: 'pc', error: await this.check(device.networkIp) };
  }

  /** Open Remote Desktop on bench PC `rawId`. */
  async open(rawId) {
    const id = String(rawId ?? '').trim();
    if (!id) throw httpError(400, 'device is required');
    const device = (await this.testNetwork.devices()).find((d) => d.id === id);
    if (!device) throw httpError(404, `${id} is not in the bench device table`);
    if (device.kind !== 'pc' || !device.networkIp) throw httpError(400, `${id} is not a PC`);
    await mkdir(this.dir, { recursive: true });
    const file = path.join(this.dir, `${id.replace(/[^A-Za-z0-9_.-]/g, '_')}.rdp`);
    await writeFile(file, rdpFile(device), 'utf8');
    await this.launch(file);
    return { device: id, file };
  }
}

export { RemoteDesktopService, probe, rdpFile };
