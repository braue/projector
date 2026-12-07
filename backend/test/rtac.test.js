// The RTAC JSON API client (against a local HTTPS stand-in) and the RTAC
// service (against a scripted client): auth fallback, SSE, multipart,
// overview marks, tags, project jobs and firmware runs.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listReleases, modelFolder, parseFirmware, pickRelease, releasesFor } from '../lib/firmwareReleases.js';
import { RtacApi, multipartFrame, problem, sseParser, symbolValues } from '../lib/rtacApi.js';
import { JobRegistry } from '../services/jobs.js';
import { RtacService, rtacFileName } from '../services/rtac.js';

// --- pure helpers --------------------------------------------------------------

test('rtac api: SSE frames split across chunks, comments skipped', () => {
  const seen = [];
  const feed = sseParser((e) => seen.push(e));
  feed('event: x\ndata: [1');
  feed(',2]\n\n: beat\n\ndata: a\r\ndata: b\r\n\r\n');
  assert.deepEqual(seen, [{ event: 'x', data: '[1,2]' }, { event: 'message', data: 'a\nb' }]);
});

test('rtac api: symbol values from an array or an object', () => {
  assert.deepEqual(symbolValues([{ Name: 'A', Value: true }, { Name: 'B' }, null]),
    [{ name: 'A', value: true }, { name: 'B', value: null }]);
  assert.deepEqual(symbolValues({ A: 1 }), [{ name: 'A', value: 1 }]);
  assert.deepEqual(symbolValues({ Symbols: [{ Name: 'C', Value: 's' }] }), [{ name: 'C', value: 's' }]);
});

test('rtac api: problem bodies read as one line', () => {
  assert.equal(problem(403, '{"title":"Forbidden","status":403,"detail":"no API Login"}'), 'HTTP 403: Forbidden — no API Login');
  assert.equal(problem(500, '<h1>Oops</h1>'), 'HTTP 500: Oops');
  assert.equal(problem(404, ''), 'HTTP 404');
});

test('rtac api: multipart frame', () => {
  const f = multipartFrame([['FilePath', '/a.exp']], 'Project', 'a.exp');
  const boundary = f.type.split('boundary=')[1];
  assert.match(f.head.toString(), new RegExp(`^--${boundary}\r\nContent-Disposition: form-data; name="FilePath"\r\n\r\n/a.exp\r\n`));
  assert.match(f.head.toString(), /name="Project"; filename="a.exp"\r\nContent-Type: application\/octet-stream\r\n\r\n$/);
  assert.equal(f.tail.toString(), `\r\n--${boundary}--\r\n`);
});

test('rtac service: stored file names', () => {
  assert.equal(rtacFileName('folder/Eunice 35kV DAC.exp'), 'Eunice_35kV_DAC.exp');
  assert.equal(rtacFileName('Gulfport_DAC'), 'Gulfport_DAC.exp');
});

// --- the client over HTTPS -----------------------------------------------------

function certificate(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost',
    '-days', '1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  return { key, cert };
}

let opensslMissing = false;
try {
  execFileSync('openssl', ['version'], { stdio: 'ignore' });
} catch {
  opensslMissing = true;
}

/** A stand-in RTAC: `tokenWorks` decides whether Basic auth gets a token
 *  or the web login (with its cookie) has to be used. */
async function standIn({ tokenWorks, login = {}, booting = false }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rtacapi-'));
  const { key, cert } = certificate(dir);
  const log = [];
  const server = https.createServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      log.push({ method: req.method, url: req.url, headers: req.headers, body });
      const authed = req.headers.authorization === 'Bearer T1' || /session=abc/.test(req.headers.cookie ?? '');
      const json = (status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (req.url === '/api/v1/auth/token') {
        if (tokenWorks && req.headers.authorization === `Basic ${Buffer.from('SEL:SEL').toString('base64')}`) {
          return json(200, { AccessToken: 'T1', TokenType: 'Bearer', ExpiresIn: 3600 });
        }
        return json(401, { title: 'Unauthorized', status: 401 });
      }
      if (req.url === '/' && booting) return res.end('<p>Starting…</p>');
      if (req.url === '/') {
        res.writeHead(200, { 'Set-Cookie': 'pre=1; Path=/' });
        return res.end('<input type="hidden" id="temp_auth_token" value="tok42">');
      }
      if (req.url.startsWith('/auth.sel')) {
        if (!String(body).includes('temp_auth_token=tok42')) return json(400, {});
        if (String(body).includes('password=nope&')) return res.end('Invalid username or password');
        res.writeHead(200, { 'Set-Cookie': 'session=abc; HttpOnly' });
        return res.end('0f0e0d0c-0b0a-0908-0706-050403020100');
      }
      if (!authed) return json(401, { title: 'Unauthorized', status: 401 });
      if (req.url === '/api/v1/id') return json(200, { FID: { Raw: 'SEL-3555-R151' } });
      if (req.url === '/api/v1/projects' && req.method === 'POST') return json(201, { FilePath: '/a.exp' });
      if (req.url === '/api/v1/logic-engine/symbols/X.Y' && req.method === 'PUT') return json(200, {});
      if (req.url.startsWith('/api/v1/logic-engine/symbol-groups/g1')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: [{"Name":"A","Value":true}]\n\n');
        setTimeout(() => res.end('data: [{"Name":"A","Value":false}]\n\n'), 20);
        return undefined;
      }
      return json(404, { title: 'Not Found', status: 404 });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const api = new RtacApi('127.0.0.1', { port: server.address().port, ...login });
  return {
    api,
    log,
    dir,
    async close() {
      api.close();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test('rtac api: bearer token from Basic auth', { skip: opensslMissing }, async () => {
  const rtac = await standIn({ tokenWorks: true });
  try {
    assert.equal((await rtac.api.id()).FID.Raw, 'SEL-3555-R151');
    await rtac.api.writeSymbol('X.Y', false);
    const put = rtac.log.find((r) => r.method === 'PUT');
    assert.equal(put.headers.authorization, 'Bearer T1');
    assert.equal(put.body.toString(), 'false');
    assert.equal(rtac.log.filter((r) => r.url === '/api/v1/auth/token').length, 1, 'token reused');
  } finally {
    await rtac.close();
  }
});

test('rtac api: web login cookie when the token is refused; multipart upload; SSE', { skip: opensslMissing }, async () => {
  const rtac = await standIn({ tokenWorks: false });
  try {
    assert.equal((await rtac.api.id()).FID.Raw, 'SEL-3555-R151');
    const login = rtac.log.find((r) => r.url.startsWith('/auth.sel'));
    assert.match(login.headers.cookie, /pre=1/);

    const exp = path.join(rtac.dir, 'a.exp');
    await writeFile(exp, 'PROJECT-BYTES');
    const progress = [];
    assert.equal(await rtac.api.uploadProject(exp, 'a.exp', (p) => progress.push(p)), 'a.exp');
    const post = rtac.log.find((r) => r.url === '/api/v1/projects');
    assert.match(post.headers.cookie, /session=abc/);
    assert.match(post.body.toString(), /name="FilePath"\r\n\r\n\/a\.exp\r\n/);
    assert.match(post.body.toString(), /filename="a.exp"\r\nContent-Type: application\/octet-stream\r\n\r\nPROJECT-BYTES\r\n--/);
    assert.equal(Number(post.headers['content-length']), post.body.length);
    assert.equal(progress.at(-1), 1);

    const seen = [];
    const result = await rtac.api.streamGroup('g1', (v) => seen.push(...v), new AbortController().signal);
    assert.equal(result.streamed, true);
    assert.deepEqual(seen, [{ name: 'A', value: true }, { name: 'A', value: false }]);

    await assert.rejects(rtac.api.json('GET', 'nope'), /nope: HTTP 404: Not Found/);
  } finally {
    await rtac.close();
  }
});

test('rtac api: a login refused is 401; a web server still starting is not (a reboot keeps waiting)', { skip: opensslMissing }, async () => {
  const booting = await standIn({ tokenWorks: false, booting: true });
  try {
    const err = await booting.api.id().catch((e) => e);
    assert.match(err.message, /no login form/);
    assert.equal(err.status, null);
  } finally {
    await booting.close();
  }
  const wrong = await standIn({ tokenWorks: false, login: { password: 'nope' } });
  try {
    const err = await wrong.api.id().catch((e) => e);
    assert.match(err.message, /rejected/);
    assert.equal(err.status, 401);
  } finally {
    await wrong.close();
  }
});

test('rtac api: a login value with & = + % does not split the form body', { skip: opensslMissing }, async () => {
  const rtac = await standIn({ tokenWorks: false, login: { username: 'SEL', password: 'a&b=c+d%e!' } });
  try {
    await rtac.api.id();
    const login = rtac.log.find((r) => r.url.startsWith('/auth.sel'));
    assert.match(login.body.toString(), /^session_username=SEL&password=a%26b%3Dc%2Bd%25e!&auto_login=false&/);
  } finally {
    await rtac.close();
  }
});

// --- the service -----------------------------------------------------------------

function scriptedClient() {
  const calls = [];
  const state = { fid: 'FID-A', down: false, fingerprint: 'fp1', logs: [] };
  const client = {
    calls,
    state,
    close() {},
    async id() {
      if (state.down) throw new Error('ECONNREFUSED');
      return { FID: { Raw: state.fid } };
    },
    status: async () => ({ Online: true, Project: { State: 'Running' } }),
    fingerprint: async () => state.fingerprint,
    systemSettings: async () => { throw Object.assign(new Error('projects/active/system-settings: HTTP 404'), { status: 404 }); },
    connections: async () => [{ Name: 'R1', Status: 'Online' }],
    symbols: async (filter) => {
      calls.push(['symbols', filter]);
      return [{ Name: 'A.B', Type: 'BOOL', Task: 'Main' }];
    },
    readSymbol: async (name) => ({ Name: name, Value: 7 }),
    writeSymbol: async (name, value) => calls.push(['write', name, value]),
    createGroup: async (names) => {
      calls.push(['group', names]);
      return 'g';
    },
    deleteGroup: async (id) => calls.push(['ungroup', id]),
    streamGroup: async (_id, onValues, signal) => {
      onValues([{ name: 'A.B', value: true }]);
      await new Promise((_, reject) => {
        if (signal.aborted) reject(new Error('Aborted'));
        signal.addEventListener('abort', () => reject(new Error('Aborted')));
      });
    },
    projects: async () => ['Run.exp', 'Old.exp'],
    deleteProject: async (file) => calls.push(['delete', file]),
    downloadActive: async (toFile) => {
      calls.push(['download']);
      await writeFile(toFile, 'running exp');
    },
    uploadProject: async (file, name, onProgress) => {
      calls.push(['upload', await readFile(file, 'utf8'), name]);
      onProgress(1);
      return name;
    },
    command: async (project, command) => {
      calls.push(['command', project, command]);
      state.logs = [];
      setTimeout(() => state.logs.push({ Type: 'Information', Message: 'Validating...' }), 2);
      setTimeout(() => {
        state.logs.push({ Type: 'Information', Message: 'Complete' });
        state.fingerprint = 'fp2';
      }, 6);
      return 'c1';
    },
    commandLogs: async () => [...state.logs],
    stageFirmware: async (file, name) => calls.push(['stage', name, file]),
    upgradeFirmware: async () => {
      calls.push(['upgrade']);
      state.down = true;
      setTimeout(() => {
        state.down = false;
        if (!state.failUpgrade) state.fid = 'FID-B';
      }, 15);
    },
  };
  return client;
}

const auths = [];
// What the AcRTAC fake and the RTAC uploads did, in order; and how many
// exports ever ran at once.
const timeline = [];
const flaked = new Set();
let exporting = 0;
let maxExporting = 0;

async function service(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'rtacsvc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clients = new Map();
  const jobs = new JobRegistry();
  const acrtacCalls = [];
  const refreshed = { count: 0 };
  const bench = [
    { id: '3555-1', kind: 'rtac', networkIp: '10.0.0.1', port: '3' },
    { id: '3555-2', kind: 'rtac', networkIp: '10.0.0.2', port: '4', user: 'ops', password: 'x1' },
    { id: 'Pi', kind: 'other', networkIp: '', port: '24' },
  ];
  const reboots = [];
  const settings = {};
  const testNetwork = {
    settings: { get: async () => settings },
    devices: async () => bench,
    bridge: async (request) => {
      reboots.push(request);
      const client = clients.get(request.networkIp);
      if (request.networkIp === '10.0.0.2') return {}; // takes the request, never goes down
      client.state.down = true;
      setTimeout(() => { client.state.down = false; }, 20);
      return { rebooting: true };
    },
    state: () => ({ scan: { devices: [{ id: '3555-1', project: { name: 'Run', state: 'running' } }] } }),
    scan: async () => {},
  };
  const svc = new RtacService({
    dataDir: dir,
    jobs,
    testNetwork,
    client: (host, auth) => {
      auths.push([host, auth?.username, auth?.password]);
      if (!clients.has(host)) clients.set(host, scriptedClient());
      return clients.get(host);
    },
    acrtac: async (script, request, options) => {
      acrtacCalls.push({ script, request, settleOnExit: options?.settleOnExit ?? false });
      if (request.command === 'export') {
        timeline.push(`export ${request.projects.join('+')} start`);
        exporting += 1;
        maxExporting = Math.max(maxExporting, exporting);
        await new Promise((resolve) => setTimeout(resolve, 15));
        exporting -= 1;
        timeline.push(`export ${request.projects.join('+')} end`);
        const results = [];
        for (const name of request.projects) {
          if (name === 'Flaky' && !flaked.has(name)) {
            flaked.add(name);
            throw new Error('AcRtacCmd stopped responding');
          }
          if (name === 'NoPython') {
            const err = new Error('Python was not found on PATH');
            err.permanent = true;
            throw err;
          }
          if (name === 'Missing') {
            results.push({ project: name, success: false, error: 'no such project' });
            continue;
          }
          await writeFile(path.join(request.directory, `${name}.exp`), `exported ${name}`);
          results.push({ project: name, success: true, output: `${name}.exp` });
        }
        return { results };
      }
      if (request.command === 'import_exp') {
        acrtacCalls.at(-1).content = await readFile(request.file, 'utf8');
        return { name: `${request.name}_1` };
      }
      return {};
    },
    catalog: { refresh: () => { refreshed.count += 1; } },
    timing: {
      commandPollMs: 2, upgradeSettleMs: 1, upgradePollMs: 3, pollMs: 2, retryMs: 2,
      rebootPollMs: 3, rebootGoneMs: 60, rebootTimeoutMs: 500, acrtacRetryMs: 1,
    },
  });
  const settle = async (id) => {
    for (;;) {
      const job = jobs.get(id);
      if (job.status !== 'running') return job;
      await new Promise((resolve) => setTimeout(resolve, 3));
    }
  };
  return { svc, dir, jobs, clients, settle, acrtacCalls, refreshed, reboots, bench, settings };
}

test('rtac service: overview keeps what answered, marks after an activate', async (t) => {
  const { svc, clients, settle } = await service(t);
  let o = await svc.overview('3555-1');
  assert.equal(o.id.FID.Raw, 'FID-A');
  assert.equal(o.system, null);
  assert.equal(o.errors.system, undefined, 'an endpoint the RTAC lacks is no error');
  clients.get('10.0.0.1').systemSettings = async () => { throw Object.assign(new Error('HTTP 405'), { status: 405 }); };
  assert.deepEqual((await svc.overview('3555-1')).errors, {});
  clients.get('10.0.0.1').systemSettings = async () => { throw Object.assign(new Error('HTTP 500'), { status: 500 }); };
  assert.match((await svc.overview('3555-1')).errors.system, /HTTP 500/);
  assert.equal(o.mark, null);
  assert.equal(o.changed, false);

  const { job } = await svc.command({ device: '3555-1', command: 'Activate', file: 'Old.exp' });
  const done = await settle(job);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(clients.get('10.0.0.1').calls.find((c) => c[0] === 'command'), ['command', 'Old', 'Activate']);
  assert.ok(done.log.includes('Information: Complete'));
  o = await svc.overview('3555-1');
  assert.equal(o.mark.fingerprint, 'fp2');
  assert.equal(o.changed, false);
  clients.get('10.0.0.1').state.fingerprint = 'fp3';
  assert.equal((await svc.overview('3555-1')).changed, true);

  await assert.rejects(svc.overview('Pi'), /not an RTAC/);
  await assert.rejects(svc.overview('nope'), /not in the bench/);
});

test('rtac service: tag search, write, watch, watch lists', async (t) => {
  const { svc, clients } = await service(t);
  await svc.symbols('3555-1', 'Breaker');
  await svc.symbols('3555-1', 'R1.*');
  await svc.symbols('3555-1', '');
  assert.deepEqual(clients.get('10.0.0.1').calls.filter((c) => c[0] === 'symbols').map((c) => c[1]),
    ['*Breaker*', 'R1.*', '*']);

  assert.deepEqual(await svc.writeSymbol('3555-1', { name: 'A.B', value: false }), { name: 'A.B', value: 7 });
  await assert.rejects(svc.writeSymbol('3555-1', { name: 'A.B', value: { x: 1 } }), /must be a string/);

  const controller = new AbortController();
  const seen = [];
  const watching = svc.watch('3555-1', ['A.B', 'A.B', ' '], {
    onValues: (v) => {
      seen.push(...v);
      controller.abort();
    },
    signal: controller.signal,
  });
  await watching;
  assert.deepEqual(seen, [{ name: 'A.B', value: true }]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const calls = clients.get('10.0.0.1').calls;
  assert.deepEqual(calls.find((c) => c[0] === 'group'), ['group', ['A.B']]);
  assert.deepEqual(calls.find((c) => c[0] === 'ungroup'), ['ungroup', 'g']);

  assert.deepEqual(await svc.saveWatchList('Run', ['A.B', 'A.B', 'C']), { project: 'Run', tags: ['A.B', 'C'] });
  assert.deepEqual((await svc.watchList('Run')).tags, ['A.B', 'C']);
  assert.deepEqual((await svc.watchList('Other')).tags, []);
});

test('rtac service: projects listed, running one not deletable, upload + activate a job', async (t) => {
  const { svc, dir, clients, settle } = await service(t);
  assert.deepEqual(await svc.projectFiles('3555-1'), { files: ['Run.exp', 'Old.exp'], running: 'Run' });
  await assert.rejects(svc.deleteProject('3555-1', 'Run.exp'), /Run is running/);
  await svc.deleteProject('3555-1', 'Old.exp');
  // no scan row for 3555-2 (and a rescan doesn't give one): nothing deleted
  await svc.overview('3555-2').catch(() => {});
  await assert.rejects(svc.deleteProject('3555-2', 'Old.exp'), /can't tell which project 3555-2 is running/);

  const temp = path.join(dir, 'upload-tmp');
  await writeFile(temp, 'EXP');
  const { job } = await svc.upload({ device: '3555-1', activate: 'true' }, { path: temp, originalname: 'New Proj.exp' });
  const done = await settle(job);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(done.meta, { type: 'test-upload', device: '3555-1', project: 'New_Proj' });
  const calls = clients.get('10.0.0.1').calls;
  assert.deepEqual(calls.find((c) => c[0] === 'upload'), ['upload', 'EXP', 'New_Proj.exp']);
  assert.deepEqual(calls.find((c) => c[0] === 'command'), ['command', 'New_Proj', 'Activate']);
  await assert.rejects(readFile(temp), /ENOENT/, 'the temp upload is removed');

  const bad = path.join(dir, 'bad');
  await writeFile(bad, 'x');
  await assert.rejects(svc.upload({ device: '3555-1' }, { path: bad, originalname: 'x.txt' }), /not an .exp/);
  await assert.rejects(readFile(bad), /ENOENT/);
});

test('rtac service: firmware on several RTACs in turn; one that comes back unchanged fails alone', async (t) => {
  const { svc, dir, clients, settle } = await service(t);
  const temp = path.join(dir, 'fw');
  await writeFile(temp, 'UPG');
  svc.overview('3555-2'); // make its client
  await new Promise((resolve) => setTimeout(resolve, 1));
  clients.get('10.0.0.2').state.failUpgrade = true;
  const { job } = await svc.firmware({ devices: '3555-1,3555-2' }, { path: temp, originalname: 'R151-V3.upg' });
  const done = await settle(job);
  assert.equal(done.status, 'error');
  assert.match(done.error, /^3555-2: back up still on FID-A$/);
  assert.deepEqual(done.meta.done, ['3555-1']);
  assert.deepEqual(done.meta.failed, ['3555-2']);
  assert.equal(done.meta.current, null);
  assert.equal(clients.get('10.0.0.1').state.fid, 'FID-B');
  assert.deepEqual(clients.get('10.0.0.1').calls.filter((c) => c[0] !== 'symbols').map((c) => c[0]), ['stage', 'upgrade']);
  await assert.rejects(readFile(temp), /ENOENT/);

  await assert.rejects(svc.firmware({ devices: [] }), /at least one RTAC/);
});

test('firmware library: folder = model, names give the release, newest first', async (t) => {
  assert.deepEqual(parseFirmware('SEL-3555-R156-V1-Z000174-D20260924.upg'), {
    model: '3555', release: 'R156', version: 'V1', label: 'R156-V1', z: '000174', date: '2026-09-24',
  });
  assert.equal(parseFirmware('SEL-3532-N-R152-V4-Z000359-D20250814').model, '3532-N');
  assert.equal(parseFirmware('SEL-3530-4-R151-V2-Z000201-D20250601.upg').model, '3530-4');
  assert.equal(parseFirmware('notes.txt'), null);
  assert.equal(modelFolder(['3530', '3530-4', '3532'], '3530-4'), '3530-4', 'its own folder over the shorter one');
  assert.equal(modelFolder(['3530', '3532'], '3530-4'), '3530');
  assert.equal(modelFolder(['3530', '3532'], '3532-N'), '3532');
  assert.equal(modelFolder(['3530'], '3530X'), null);

  const root = await mkdtemp(path.join(os.tmpdir(), 'releases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [dir, name] of [
    ['3555', 'SEL-3555-R156-V1-Z000174-D20260924.upg'],
    ['3555', 'SEL-3555-R156-V1-Z000170-D20260801.upg'],
    ['3555', 'SEL-3555-R154-V2-Z000150-D20250410.upg'],
    ['3555', 'readme.txt'],
    ['3532', 'SEL-3532-N-R152-V4-Z000359-D20250814.upg'],
    ['3530', 'SEL-3530-R151-V5-Z000201-D20250601.upg'],
    ['3530-4', 'SEL-3530-4-R151-V2-Z000202-D20250602.upg'],
  ]) {
    await mkdir(path.join(root, dir), { recursive: true });
    await writeFile(path.join(root, dir, name), 'UPG');
  }
  const list = await listReleases(root);
  assert.deepEqual(list.filter((r) => r.model === '3555').map((r) => r.name), [
    'SEL-3555-R156-V1-Z000174-D20260924.upg',
    'SEL-3555-R156-V1-Z000170-D20260801.upg',
    'SEL-3555-R154-V2-Z000150-D20250410.upg',
  ]);
  assert.deepEqual(list.find((r) => r.name.startsWith('SEL-3530-4')).model, '3530-4');
  assert.equal(pickRelease(list, 'R156-V1', '3555').name, 'SEL-3555-R156-V1-Z000174-D20260924.upg', 'the newest build');
  assert.equal(pickRelease(list, 'R152-V4', '3532-N').name, 'SEL-3532-N-R152-V4-Z000359-D20250814.upg');
  assert.equal(pickRelease(list, 'R151-V2', '3530-4').model, '3530-4');
  assert.equal(pickRelease(list, 'R151-V5', '3530-4'), null, 'a 3530 file never goes to a 3530-4');
  assert.deepEqual(releasesFor(list, '3530').map((r) => r.label), ['R151-V5']);
  await assert.rejects(listReleases(path.join(root, 'nope')), /ENOENT/);
});

test('rtac service: a library release sends each RTAC its own file; one with none stops the run before it starts', async (t) => {
  const { svc, clients, settle, settings } = await service(t);
  const root = await mkdtemp(path.join(os.tmpdir(), 'releases-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '3555'));
  await writeFile(path.join(root, '3555', 'SEL-3555-R156-V1-Z000174-D20260924.upg'), 'UPG');
  settings.firmwareReleasesDir = root;

  const listed = await svc.releases();
  assert.equal(listed.root, root);
  assert.equal(listed.error, null);
  assert.deepEqual(listed.releases.map((r) => [r.model, r.label]), [['3555', 'R156-V1']]);
  assert.equal(listed.releases[0].file, undefined, 'no paths sent to the page');

  await svc.overview('3555-1');
  clients.get('10.0.0.1').state.fid = 'SEL-3555-R154-V2-Z008003-D20250410';
  const done = await settle((await svc.firmware({ devices: '3555-1', release: 'R156-V1' })).job);
  assert.equal(done.status, 'done', done.error);
  const stage = clients.get('10.0.0.1').calls.find((c) => c[0] === 'stage');
  assert.deepEqual(stage, ['stage', 'SEL-3555-R156-V1-Z000174-D20260924.upg', path.join(root, '3555', 'SEL-3555-R156-V1-Z000174-D20260924.upg')]);

  await svc.overview('3555-2');
  clients.get('10.0.0.2').state.fid = 'SEL-3532-N-R150-V1-Z000100-D20240101';
  clients.get('10.0.0.1').state.fid = 'SEL-3555-R154-V2-Z008003-D20250410';
  await assert.rejects(svc.firmware({ devices: '3555-1,3555-2', release: 'R156-V1' }), /no R156-V1 in .* for 3555-2 \(3532-N\)/);

  settings.firmwareReleasesDir = path.join(root, 'gone');
  assert.match((await svc.releases()).error, /not found/);
});

test('rtac service: AcRTAC only touches files here — database upload exports then sends over the API; Read downloads then imports + opens', async (t) => {
  const { svc, clients, settle, acrtacCalls, refreshed } = await service(t);
  let done = await settle((await svc.uploadDatabase({ device: '3555-1', project: 'Station A', activate: false })).job);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(acrtacCalls.map((c) => [c.script, c.request.command, c.request.format]), [['acrtac_bridge.py', 'export', 'exp']]);
  const sent = clients.get('10.0.0.1').calls.find((c) => c[0] === 'upload');
  assert.ok(sent, 'nothing sent over the API');
  assert.equal(done.result.file, 'Station_A.exp');
  assert.equal(sent[1], 'exported Station A');

  acrtacCalls.length = 0;
  done = await settle((await svc.read({ device: '3555-1' })).job);
  assert.equal(done.status, 'done', done.error);
  assert.deepEqual(acrtacCalls.map((c) => [c.script, c.request.command ?? null, c.settleOnExit]), [
    ['acrtac_bridge.py', 'import_exp', false],
    ['acrtac_open.py', null, true],
  ]);
  assert.equal(acrtacCalls[0].request.name, 'Run');
  assert.ok(acrtacCalls[0].content.length > 0, 'the import got no downloaded file');
  assert.deepEqual(acrtacCalls[1].request, { name: 'Run_1' });
  assert.equal(refreshed.count, 1);
  await assert.rejects(svc.uploadDatabase({ device: '3555-1' }), /project is required/);
});

test('rtac service: reboot through the web page, followed over the API until back; one that never goes down fails alone', async (t) => {
  const { svc, clients, settle, reboots } = await service(t);
  // make both clients exist (the bridge fakes reach into them)
  await svc.overview('3555-1');
  await svc.overview('3555-2').catch(() => {});
  const done = await settle((await svc.reboot({ devices: ['3555-1', '3555-2'] })).job);
  assert.equal(done.status, 'error');
  assert.deepEqual(reboots.map((r) => [r.command, r.networkIp]), [['reboot', '10.0.0.1'], ['reboot', '10.0.0.2']]);
  assert.deepEqual(done.meta.done, ['3555-1']);
  assert.deepEqual(done.meta.down, ['3555-1']);
  assert.deepEqual(done.meta.failed, ['3555-2']);
  assert.match(done.error, /3555-2: never went down/);
  assert.ok(clients.get('10.0.0.1'));
  await assert.rejects(svc.reboot({ devices: [] }), /at least one RTAC/);
  await assert.rejects(svc.reboot({ devices: ['Pi'] }), /not an RTAC/);
});

test('rtac service: each RTAC logs in with its bench login, SEL / SEL by default', async (t) => {
  auths.length = 0;
  const { svc, bench, reboots } = await service(t);
  await svc.overview('3555-1').catch(() => {});
  await svc.overview('3555-2').catch(() => {});
  assert.deepEqual(auths, [['10.0.0.1', 'SEL', 'SEL'], ['10.0.0.2', 'ops', 'x1']]);
  bench[1].password = 'x2';   // a changed login is a new session
  await svc.overview('3555-2').catch(() => {});
  assert.deepEqual(auths.at(-1), ['10.0.0.2', 'ops', 'x2']);
  await svc.reboot({ devices: ['3555-2'] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual([reboots.at(-1).user, reboots.at(-1).password], ['ops', 'x2']);
});

test('rtac service: uploads and reads queue — exports one at a time, overlapping the sends; one failure alone; a later job waits', async (t) => {
  const { svc, clients, settle, acrtacCalls, jobs } = await service(t);
  await svc.overview('3555-1');
  await svc.overview('3555-2').catch(() => {});
  for (const c of clients.values()) {
    const upload = c.uploadProject.bind(c);
    c.uploadProject = async (file, name, progress) => {
      timeline.push(`send ${name} start`);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const stored = await upload(file, name, progress);
      timeline.push(`send ${name} end`);
      return stored;
    };
  }
  timeline.length = 0;
  maxExporting = 0;
  const first = (await svc.uploadDatabase({
    items: [{ device: '3555-2', project: 'B' }, { device: '3555-1', project: 'A' }], activate: false,
  })).job;
  const second = (await svc.uploadDatabase({ items: [{ device: '3555-1', project: 'Missing' }], activate: false })).job;
  // the second waits its turn
  assert.equal(jobs.get(second).meta.steps['3555-1'], 'queued');
  assert.match(jobs.get(second).waiting ?? '', /ahead of it/);
  let done = await settle(first);
  assert.equal(done.status, 'done', done.error);
  // one project per AcRTAC session, in send order, never two at once
  assert.deepEqual(acrtacCalls.filter((c) => c.request.command === 'export').slice(0, 2).map((c) => c.request.projects), [['B'], ['A']]);
  assert.equal(maxExporting, 1);
  // A's export ran while B was being sent
  assert.ok(timeline.indexOf('export A start') < timeline.indexOf('send B.exp end'), timeline.join(' | '));
  assert.ok(timeline.indexOf('send B.exp start') < timeline.indexOf('export A end'), timeline.join(' | '));
  assert.deepEqual(done.meta.done, ['3555-2', '3555-1']);
  assert.equal(clients.get('10.0.0.1').calls.find((c) => c[0] === 'upload')[1], 'exported A');
  done = await settle(second);
  assert.equal(done.status, 'error');
  assert.deepEqual(done.meta.failed, ['3555-1']);
  assert.match(done.error, /could not export Missing/);
  await assert.rejects(svc.uploadDatabase({ items: [{ device: '3555-1', project: 'A' }, { device: '3555-1', project: 'B' }] }), /listed twice/);

  // a project two RTACs share is exported once
  acrtacCalls.length = 0;
  done = await settle((await svc.uploadDatabase({
    items: [{ device: '3555-1', project: 'A' }, { device: '3555-2', project: 'A' }], activate: false,
  })).job);
  assert.equal(done.status, 'done', done.error);
  assert.equal(acrtacCalls.filter((c) => c.request.command === 'export').length, 1);

  acrtacCalls.length = 0;
  done = await settle((await svc.read({ devices: ['3555-1', '3555-2'] })).job);
  assert.equal(done.status, 'done', done.error);
  // several: imported, none opened
  assert.deepEqual(acrtacCalls.map((c) => c.script), ['acrtac_bridge.py', 'acrtac_bridge.py']);
  assert.deepEqual(Object.keys(done.meta.names), ['3555-1', '3555-2']);
});

test('rtac service: a failed selacrtac call is tried again (3 in all), a permanent one is not', async (t) => {
  const { svc, settle, acrtacCalls, jobs } = await service(t);
  flaked.clear();
  const exportsOf = (name) => acrtacCalls.filter((c) => c.request.command === 'export' && c.request.projects[0] === name).length;
  let done = await settle((await svc.uploadDatabase({ items: [{ device: '3555-1', project: 'Flaky' }], activate: false })).job);
  assert.equal(done.status, 'done', done.error);
  assert.equal(exportsOf('Flaky'), 2);
  assert.equal(done.meta.tries['3555-1'], 2);
  assert.ok(done.log.some((l) => /trying again \(2 of 3\)/.test(l)), done.log.join('\n'));

  done = await settle((await svc.uploadDatabase({ items: [{ device: '3555-1', project: 'Missing' }], activate: false })).job);
  assert.equal(done.status, 'error');
  assert.equal(exportsOf('Missing'), 3);

  done = await settle((await svc.uploadDatabase({ items: [{ device: '3555-1', project: 'NoPython' }], activate: false })).job);
  assert.equal(done.status, 'error');
  assert.equal(exportsOf('NoPython'), 1);
});
